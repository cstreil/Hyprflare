# API and integrations

Send mail and manage domains, accounts, mailboxes, calendars and bookings from your own code.

The calendar also syncs both ways with phone and desktop calendar apps over CalDAV (and contacts over CardDAV) once an administrator turns it on; see [Calendar and contacts sync](caldav-carddav.md).

## Create API keys

| Key | Create it in | Scopes |
| --- | --- | --- |
| Personal | **Settings → API keys** | Such as `send`, `read`, `calendar:read`, `calendar:write`, `jmap`, MCP mail access |
| Admin | **Admin → API keys** (asks you to confirm identity) | `domains`, `accounts`, `mailboxes`, `storage` |

Creating a key that reaches mail or administers the installation asks you to confirm your identity (calendar-only keys do not). Admin keys need an owner who is still an admin, and cannot read or send mail. **All keys are deleted** when the password or two-step sign-in changes.

## Send email

```bash
curl https://mail.example.com/api/v1/send \
  -H "Authorization: Bearer $MAILFLARE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "mailboxId": "<mailbox id>",
    "from": "support@example.com",
    "to": "user@example.net",
    "subject": "Report",
    "text": "Hello."
  }'
```

| Field | Notes |
| --- | --- |
| `mailboxId` | Required: the sending mailbox. Limited keys get 404 without it. |
| `from` | Sender address |
| `to`, `cc`, `bcc` | Comma-separated string or array; names allowed (`"Maya Chen" <maya@example.net>`). 50 recipients in total. |
| `subject`, `text` | Message |
| `attachments` | `[{ "filename", "type", "contentBase64" }]` |
| `inReplyTo`, `references` | Parent Message-ID and chain, to thread replies. When the parent belongs to a mailbox the sender may use, sending marks it `$answered`. A forward sent from the web composer marks the source `$forwarded`. |

Request body with copies and an attachment:

```json
{
  "mailboxId": "<mailbox id>",
  "from": "support@example.com",
  "to": ["user@example.net", "\"Maya Chen\" <maya@example.net>"],
  "cc": "ops@example.com",
  "bcc": ["audit@example.com"],
  "subject": "Report",
  "text": "Attached.",
  "attachments": [
    { "filename": "report.pdf", "type": "application/pdf", "contentBase64": "<base64 data>" }
  ]
}
```

Threaded reply:

```json
{
  "mailboxId": "<mailbox id>",
  "from": "support@example.com",
  "to": "user@example.net",
  "subject": "Re: Report",
  "text": "Thanks, received.",
  "inReplyTo": "<CAF1abc@mail.example.net>",
  "references": ["<CAF0root@mail.example.net>", "<CAF1abc@mail.example.net>"]
}
```

### Size limits

| Limit | Value |
| --- | --- |
| `/api/v1/send` JSON body | 40 MiB (about 30 MB of files) |
| Composer attachments | 10 files |
| Outgoing per file and total | Admin sets on **General**: 1 MB up to 100 MB; default 100 MB. Files over 20 MB upload in 64 MiB parts straight to storage |
| Incoming | 25 MB decoded attachments (and a count limit), else rejected. Cloudflare also caps the raw message at 25 MiB. |

**Cloudflare sending** allows a whole encoded message of up to 25 MiB (files stay attached up to the admin's direct-attach limit, 20 MB by default), 50 recipients, 998-character subject and 16 KB headers. Files past that limit become download cards valid 30 days. **Anyone with the link can download.** 

Resend and SES follow the same direct-attach limit (never above Gmail's 25 MB), and use download cards beyond that. Admins set it on **General** from 1 to 25 MB.

The web composer sends HTML with a plain-text copy. Quotes are wrapped in `<div class="mailflare-quote" data-mailflare-quote="1">`.

## Search

`GET /api/messages?q=...` (session) or `GET /api/v1/messages?q=...` (key with `read`).

| Syntax | Meaning |
| --- | --- |
| `invoice` | Prefix match (`inv` finds "invoice") |
| `"private window"` | Exact phrase |
| `-word` | Exclude |
| `from:maya`, `to:sam`, `subject:report` | One field (`to:` includes Cc) |
| `has:attachment` | Has a non-inline attachment |
| `is:unread`, `is:read`, `is:starred` | Flags |
| `label:Rechnungen`, `label:"Q3 Orders"` | Messages with that label, by name without regard to case |
| `in:inbox`, `in:sent`, `in:archived`, `in:drafts`, `in:spam`, `in:trash` | One system folder |
| `in:Finanzen`, `in:"Finanzen/Steuer"` | A folder by path, including its subfolders; without regard to case |
| `after:2026-09-01`, `before:2026-09-30` | Dates, at midnight in your time zone (or `X-Time-Zone`); `before` excludes the day |

Terms combine with AND. Suggestions: `in:"Finanzen/Steuer" label:Rechnungen is:unread`, `in:sent has:attachment after:2026-01-01`. Search uses a full-text index on SQLite/D1 ([other databases differ](databases.md#differences-between-databases)). Admins check or rebuild it with `GET`/`POST /api/admin/search-index`, needed only after restoring a very old backup.

## Messages and drafts

These use a signed-in session.

| Route | Purpose |
| --- | --- |
| `GET /api/messages/{id}/thread` | Conversation, oldest first, without drafts and trash |
| `GET /api/messages?group=thread` | One row per conversation, with `threadCount`, `threadUnread`, `threadMessageIds` |
| `POST /api/messages/bulk` (`action: "delete"`) | Permanently delete messages already in Trash or Spam; others counted in `skipped` |
| `POST /api/messages/empty` (`{ mailboxId, folder: "trash" \| "spam" }`) | Delete 100 at a time; returns `{ deleted, remaining }`. Repeat until `remaining` is 0. |
| `GET`/`PATCH /api/settings/trash-retention` (`{ days }`) | Auto-delete after 1–365 days; `null` for never |
| `POST /api/drafts` (`forwardOfMessageId`) | Draft with the source's attachments |
| `DELETE /api/drafts/{id}/attachments/{attachmentId}` | Remove one |
| `POST /api/send` (`draftId`) | Send the draft with stored and uploaded files |

Permanent deletes are audit-logged (`email.delete`). Auto-delete (**Settings → Inbox → Trash and Spam clean-up**) covers your own mailboxes and runs in batches of 200. Message downloads require mailbox access.

## Folders and labels

Every message is in one place: a system folder (Inbox, Sent, Drafts, Archive, Spam, Trash) or one folder you made. Folders nest up to 10 levels. Labels belong to messages, do not nest, and never move mail.

| Route | Body / query | Purpose |
| --- | --- | --- |
| `GET /api/folders?mailboxId=` | | `{ folders: [{ id, mailboxId, name, color, parentId, sortOrder, createdAt }] }` |
| `POST /api/folders` | `{ mailboxId, name, parentId?, color? }` | Create a folder and return its row |
| `PATCH /api/folders/:id` | `{ name?, parentId?, color?, sortOrder? }` | Rename, move or reorder; moves cannot create loops or pass 10 levels |
| `DELETE /api/folders/:id` | `{ mailTo }` (`archive` or `trash`, default `archive`) | Delete the folder and its subfolders; their mail moves to the chosen system folder |
| `GET /api/labels?mailboxId=` | | `{ labels: [{ id, mailboxId, name, color, keyword, sortOrder }] }` |
| `POST /api/labels` | `{ mailboxId, name, color?, keyword? }` | Create a label; its keyword is made from the name once, or given as a lowercase JMAP keyword; at most 500 labels per mailbox |
| `PATCH /api/labels/:id` | `{ name?, color?, keyword?, sortOrder? }` | Rename, recolor or set order; a rename keeps the keyword |
| `DELETE /api/labels/:id` | | Delete a label and take it off its messages |
| `POST /api/messages/labels` | `{ messageIds, add?, remove? }` | Add/remove labels on 1 to 100 messages; answers with `{ ok, action: "label", applied, skipped, undoToken }` like `/api/messages/actions` |

Errors are `{ error, code }` with `400`, `404` or `409`: `name_invalid`, `name_taken`, `too_deep`, `too_many`, `loop`, `not_found`, `keyword_taken` (`invalid_request` for malformed bodies).

- **Permissions on shared mailboxes.** Reading (`GET`) needs read access. Creating, changing or deleting folders and labels needs full access, like the folder settings routes. Adding or removing labels on messages needs send-on-behalf or higher (the same floor as starring); moving mail needs full access. A read-only delegate's label change is reported as skipped `forbidden`.
- **Deleting a folder or label a rule uses.** The reference is removed from the rule. A rule left without any action switches off (`enabled: false`) instead of silently doing nothing; a rule that still has another action (labels, flags, archive, forward) stays on. The `DELETE` answer includes `{ rules, disabled }` (and a folder delete also `{ deleted, moved }`).
- **Undo.** Label changes use the signed undo token returned by `POST /api/messages/labels`, redeemed with `POST /api/messages/actions` and `{ op: "undo", token }`. Undo restores the labels of each message; folder moves and status actions undo the same way.
- **Lists.** `GET /api/messages` accepts `folderId=` for a real folder and `labelId=` for a label's mail wherever it is filed (not Trash, Spam or drafts). They combine with `filter=unread|starred`, `q=`, `group=thread`, paging and totals. Rows carry `folderId` and `labels: [{ id, name, color }]`; a grouped conversation row carries the labels of all messages it stands for.
- **Counts.** `GET /api/messages/counts` returns `customFolders: { [folderId]: { total, unread } }` for each folder's own mail and `labels: { [labelId]: { total, unread } }`, each computed in one grouped query.
- **Rules.** Mailbox rules keep the old body (`matchField`/`matchOperator`/`matchValue`, `destination`/`folderId`/`labelIds`/`forwardTo`) and also accept a `RuleDefinition`: `{ mailboxId, name?, enabled?, match: "all"|"any", conditions: [{ field, operator, value }], actions: { place, labelIds, markRead, star, forwardTo, keepCopy }, continueRules, stepUpToken? }`. Fields are `email`, `sender`, `sender_name`, `recipient`, `title`, `content`, `attachment`, `size` (whole KB), `mail_type`; text operators are `contains`, `not_contains`, `exact`, `not_exact`, `starts_with`, `ends_with`, plus `is`/`is_not` and `greater`/`less`. A negative operator on several values means none matches; an unknown or broken condition never matches. A rule needs 1 to 10 conditions, values up to 500 characters, at most 100 rules per mailbox, 50 labels per rule. `place` is `inbox` (stored as null), `archive`, `spam`, `trash`, `folder:<id>` or null; Spam and Trash exclude every other action; a forward without a copy has no other action and a forward with a copy applies them to the copy; `mail_type` forwards always keep a copy and cannot match content, attachments or size. `continueRules` lets later rules add labels and flags; the first rule naming a place decides it. Old rules and rules the old columns can express are stored with `conditions` and `options` null; other rules set `match_value` and `pattern` empty so an older server never matches them. Spam and Trash rules run before all others. `GET /api/routing-rules?mailboxId=` returns rows in running order with `labelIds` as an array and normalized `match`, `conditions`, `actions` and `continueRules`.
  - `PATCH /api/routing-rules/:id/enabled` `{ enabled, stepUpToken? }` switches a rule on or off. Turning on a forward to an outside address needs the same proof as creating it (`routing.forward`, 401 `verification_failed`); changing conditions, match mode, options, target or copy mailbox of an outside forward needs proof too.
  - `PUT /api/routing-rules/order` `{ mailboxId, ruleIds }` reorders all mailbox rules of the mailbox (else 409 `order_conflict`).
  - `POST /api/routing-rules/apply` `{ mailboxId, ruleIds?, definition?, scope, dryRun, cursor? }` applies saved rules (all enabled ones in running order when `ruleIds` is omitted) or one unsaved definition to existing mail. `scope` is `inbox`, `archive`, `folder:<id>` or `all` (inbox, archive and all folders; never sent, drafts, spam, trash, snoozed mail or private drafts). One call checks a bounded batch newest first and answers `{ checked, matched, changed, sample, undoToken?, nextCursor, forwardsSkipped }`; `sample` has up to 20 items `{ id, from, subject, date, actions: { place, labelIds, markRead, star } }`. Repeat with `nextCursor` until null; new mail arriving during a run is neither repeated nor shifts the cursor. Forwards are skipped (`forwardsSkipped: true`); applying a spam rule teaches the spam filter nothing. Non-dry runs change messages through the normal message actions (one place per message) and return one `undoToken` per batch, redeemed with `POST /api/messages/actions` `{ op: "undo", token }`.
  - RFC 2047 encoded subjects and display names (`=?utf-8?Q?...?=`, B, folded lines, several charsets) are decoded before forward-rule matching, the same text the MIME parser gives arrival, for every receiving connector. Legacy forward rules on `title` with encoded subjects therefore now match the subject the person sees instead of the raw header (a correction). In the forward phase a negative condition on a missing or undecodable value never matches, so excluded mail is not forwarded; broken encoded words fall back to their raw text for display and positive matching.
  - All rule routes need `canManage` on the mailbox (404 otherwise). Foreign folder or label ids answer 404 `folder_not_found` / `label_not_found`; definition errors answer 400 `{ error, code }` (`conditions_count`, `invalid_field`, `invalid_operator`, `invalid_value`, `value_too_long`, `invalid_match`, `invalid_place`, `invalid_forward`, `action_required`, `mail_type_unsafe_action`, `forward_condition_unsupported`, `too_many_labels`, `name_too_long`, `too_many_rules`). On a database without the two new columns old rules, incoming mail, rule lists and folder/label deletion work; saving an extended rule answers 409 `rules_schema_missing`.
- **Export and import.** `GET /api/export/messages?mailboxId=` writes `X-Hyprflare-Folder` (folder path) and `X-Hyprflare-Labels` (quoted comma list), together with `Status` and `X-Hyprflare-Starred` for read/star state. `POST /api/import/messages` reads them back: a folder path creates nested folders, labels are created when missing, and Takeout/IMAP/EML paths create nested folders using `/` or the IMAP server's delimiter for Takeout and IMAP/Gmail labels. When a folder cannot be created (250-folder limit, more than 10 levels, or a name over 80 characters), the message goes to Archive and the path becomes a label. These export headers are trusted only for files the person uploads; connector delivery, IMAP import and normal incoming mail ignore them.
- **v1 messages.** `GET /api/v1/messages` accepts `folderId=` and `labelId=`, uses the same `q=` syntax (`in:`, `label:`), and returns rows with `labels`.

## Domain management

Adding or removing a domain also changes Cloudflare resources. See [providers](providers.md).

| Admin key (`domains`) | Purpose |
| --- | --- |
| `GET /api/v1/domains` | `{ domains, dns }`; `dns[id].auth` shows `ok` / `missing` / `unknown` for MX, SPF, DKIM, DMARC |
| `POST /api/v1/domains` | Connect a domain |
| `GET /api/v1/domains/[id]` | Get one |
| `DELETE /api/v1/domains/[id]` | [Schedule removal](#removing-a-domain) |
| `GET`/`DELETE /api/v1/domains/[id]/deletion` | Preview mailbox choices; cancel removal |
| `GET /api/v1/domains/[id]/dns` | Full DNS check |
| `POST /api/v1/domains/[id]/dns/setup` | Create a missing record: `{ "record": "mx" \| "spf" \| "dkim" \| "dmarc" }` |

Create fields: `{ hostname, enableRouting?, enableSending?, replaceMxRecords?, receivingProvider?, sendingProvider? }`. Providers are `none`, `cloudflare`, `resend`, `ses`, or the id of a mail connector plugin in the build (`GET /api/mail-providers` lists them; an unknown one is a 400). Receiving defaults to `cloudflare`; sending to `cloudflare`, or `none` if `enableSending` is `false`. Cloudflare routing and sending are set up only when chosen.

The hostname must be a zone apex, or a subdomain, that your Cloudflare credentials can access. Creating a mailbox also creates its Cloudflare routing rule to the `mailflare` Worker. DMARC setup creates `v=DMARC1; p=none`. DNS setup fails for manually managed DNS.

### Dashboard routes

Session auth.

| Route | Purpose |
| --- | --- |
| `GET`/`POST /api/domains`, `GET /api/domains/[id]`, `GET /api/domains/[id]/dns` | As above |
| `DELETE /api/domains/[id]` | Schedule removal |
| `GET`/`DELETE /api/domains/[id]/deletion` | Preview; cancel a removal not started, or stuck |
| `PUT /api/domains/[id]/sending`, `.../receiving` | Choose provider: `{ provider }` |
| `GET /api/domains/[id]/sending`, `.../receiving` | Providers with configuration |
| `DELETE /api/domains/[id]/sending`, `.../receiving` | Clean up an unselected provider: `{ target }` |
| `GET`/`POST /api/domains/[id]/resend`, `.../ses` | Sending status, setup, verify, test |
| `GET`/`POST /api/domains/[id]/receiving/[provider]` | Receiving checklist and setup (`resend`, `ses`; `POST` also `cloudflare`). `409 MX_CONFLICT` until `{ replaceMx: true }`. |
| `GET`/`PUT`/`DELETE /api/admin/resend-key` | Shared Resend key (primary admin) |
| `GET`/`PUT`/`POST`/`DELETE /api/admin/aws` | AWS credentials; `PUT` validates, `POST` re-checks (primary admin) |

### Removing a domain

Removal happens **7 days** later and can be cancelled until it runs. You must choose for every mailbox, or you get `409 MAILBOX_CHOICES_REQUIRED`:

```json
{ "mailboxes": { "mbx_1": { "action": "move", "domainId": "dom_2" }, "mbx_2": { "action": "delete" } } }
```

| Action | Effect |
| --- | --- |
| `move` | Keeps name and mail; old address stops working; matching login email changes |
| `delete` | **Deletes mailbox and mail permanently** |

The primary admin's first personal mailbox can only be moved. Large removals take several runs. If a choice becomes impossible, removal stops and shows why: cancel and reschedule. A removal running normally cannot be cancelled. To force past MTA-STS, see [force delete](mta-sts.md#force-delete).

## Account and mailbox management

A key reaches only accounts its owner created, and mailboxes of those accounts or the admin.

| Scope | Route | Purpose |
| --- | --- | --- |
| `accounts` | `GET /api/v1/accounts` | List |
| `accounts` | `POST /api/v1/accounts` | Create: `{ username, domainId, password, role?, useAllDomains?, aliases? }` |
| `accounts` | `GET /api/v1/accounts/[id]` | Get |
| `accounts` | `PATCH /api/v1/accounts/[id]` | `{ name, role, disabled, canManageMailboxes, calendarEnabled?, driveEnabled?, forwardingEmail?, password? }` |
| `mailboxes` | `GET /api/v1/mailboxes` | List |
| `mailboxes` | `POST /api/v1/mailboxes` | `{ domainId, localPart, displayName?, type?, ownerUserId? }` |
| `mailboxes` | `GET`/`PATCH /api/v1/mailboxes/[id]` | Get; update |
| `mailboxes` | `DELETE /api/v1/mailboxes/[id]` | Delete (409 for the primary admin's primary mailbox) |
| `storage` | `GET /api/v1/storage` | `{ storage: { provider, configured, bucket, endpoint }, warning }`; no credentials |
| `storage` | `POST /api/v1/storage` | Test: `{ ok, error?, latencyMs, storage }` (502 on failure) |

- `provider` is `backblaze`, `s3`, `r2` or `files` ([storage setup](deployment.md#object-storage-r2-backblaze-b2-or-aws-s3)).
- Admin keys may set `forwardingEmail` without extra confirmation, except on the owner's own account (`403 verification_required`; use the web app).
- With **Allow MCP access**, admin keys offer `manage_domains`, `manage_accounts`, `bulk_create_accounts`, `bulk_disable_accounts`, `manage_mailboxes`, `manage_storage` on `/mcp`. No mail tools.
- `bulk_create_accounts` takes up to 50 rows `{ name?, email | username + domain, personalEmail, password?, role?, sendSetupEmail? }` and `bulk_disable_accounts` up to 50 ids or emails. Both return one result per row (created/disabled, skipped, failed) and need user-management rights. Disable refuses the primary admin and your own account.

### Create an account with aliases

```json
{
  "username": "sam",
  "domainId": "dom_example_com",
  "password": "REPLACE_WITH_A_STRONG_PASSWORD",
  "useAllDomains": false,
  "aliases": [{ "domainId": "dom_example_net", "localPart": "sales" }]
}
```

This creates `sam@example.com` with alias `sales@example.net`. For MCP, pass it as `data` to `manage_accounts` with `action: "create"`.

- **API and MCP default `useAllDomains` to `true`.** Pass `false` for chosen aliases only. The dashboard defaults to `false`.
- `useAllDomains` receives and sends as the username on all your active domains, including future ones.
- Alias domains must be active and yours. Duplicates are refused, including dot and plus variants.
- An alias shares the mailbox's mail and sending rights.
- Creation is all-or-nothing. If Cloudflare routing fails, changes are rolled back; the response says if you must check by hand.

### Masked addresses

On a mailbox's settings page, **Generate masked address** creates a random alias with an optional label. Mail sent from it shows only the label or address, and replies default to it. Turning it off stops its mail, including catch-all.

## Calendar

| Route | Purpose |
| --- | --- |
| `GET /api/calendar/events?start=&end=` | List an ISO 8601 range (default next 31 days); series appear once. Each event carries `calendarId` and `useCalendarColor` |
| `POST /api/calendar/events` | `{ title, startsAt, endsAt, description?, location?, attendees?, color?, calendarId?, useCalendarColor?, repeat?, repeatDays?, timeZone?, mailboxId?, from? }`. Omitted `calendarId` is the default calendar, `null` the base calendar. Omitted `useCalendarColor` is true unless `color` is given |
| `PATCH /api/calendar/events/[eventId]` | Update an event or series. For a repeating event, pass an occurrence ID or `effectiveFrom` to change it from that occurrence onward; `calendarId` moves the series and omitted keeps it. An event whose repeat was set in another app has `repeat: "custom"` and an `rrule`; it is edited as a whole series, and sending another `repeat` replaces the rule. Only its time of day may change; a `startsAt` on another day answers 409. `useCalendarColor` true shows the calendar's colour; sending `color` without it chooses the event's own colour only when the colour differs from the stored one, so echoing the `color` returned by GET keeps a calendar-coloured event calendar-coloured. Stored hex colours (for example from a phone) are kept unchanged when omitted or echoed. Moving one occurrence of a CalDAV series to another calendar answers 409; move the whole series instead. Like `POST`, the response carries `inviteErrors` when some updated invitations could not be sent |
| `DELETE /api/calendar/events/[eventId]` | Delete an event, or a series from an occurrence |
| `GET /api/calendar/calendars` | List the user's calendars with `id`, `name`, `color`, `isVisible`, `inAvailability`, `isDefault`, `isBase` and `eventCount` |
| `POST /api/calendar/calendars` | Create a calendar: `{ name, color?, inAvailability?, isVisible? }`. At most 50 calendars, names up to 255 bytes |
| `PATCH /api/calendar/calendars/[calendarId]` | Change `name`, `color`, `isVisible`, `inAvailability`, or send `{ isDefault: true }` to make it the default |
| `DELETE /api/calendar/calendars/[calendarId]` | Delete a calendar: `{ mode: "move", targetId }` moves its events to another calendar, `{ mode: "delete" }` deletes them. One request handles one page of at most 50 events and answers `{ ok: true, done, deleted, moved }` with that page's counts; repeat the same request while `done` is `false`. The calendar row is removed last, so an interrupted delete can be repeated and continues with the remaining events. Activity is logged and video-call rooms are closed for a page before its rows are removed. No cancellation mail is sent. The base and default calendars cannot be deleted |

Auth: session, or a key with `calendar:read` / `calendar:write`. Invitations also need `send` on the mailbox. Creating, changing, deleting calendars and choosing the default need a session or a key that is not limited to mailboxes; `calendar:read` may list calendars. A mailbox-limited key with write access places events as before.

- Calendar ids are collection ids (`cal:<userId>`, `cal:<userId>:<slug>`), JMAP ids (`cal-<userId>`, `cal-<slug>`) or slugs; every lookup is within the signed-in user, and another user's id answers like an unknown one.
- `repeat`: `daily`, `weekly`, `monthly`, `weekdays`, with an optional end and skipped dates.
- With attendees and a sending mailbox, invitations, updates and cancellations are emailed as `.ics`. Failed addresses are returned in `inviteErrors`.
- MCP and assistant events send no invitations ([tools](email-assistant-and-mcp.md#calendar-tools)).
- `GET /api/calendar/feed?key=<calendar:read key>` lists all calendars; add `&calendar=<id>` to subscribe to one. Hidden calendars stay in feeds and sync.
- `POST /api/import/calendar` accepts `source.calendarId` to import into an existing calendar or `source.newCalendar: true` to use a calendar named and coloured after the file. Events in a new calendar or an existing target show that calendar's colour; the swatch stays the event's own colour only for imports without a target. File names longer than 255 UTF-8 bytes are cut at a character boundary. A new calendar that receives no event (for example all UIDs already exist) is removed again.
- A single-calendar feed link still uses a key that can read all calendars if the `calendar=` parameter is removed; treat the link as a secret and revoke it under Settings → API keys.

## Booking pages

Open **Booking** to create an event type: name, link, duration, location, weekdays, time ranges, time zone, on/off. Two disabled templates (15 and 30 minutes) get you started. Public pages need no login: `/book/<username>` and `/book/<username>/<event>`. The username is derived from your email and unique; admins can change it.

- Slots: every 15 minutes, 1 hour to 60 days ahead, only when free. Two guests cannot take one slot.
- The guest enters name, email, optional guests and notes. The booking is added to the host's calendar. Only the booker gets a confirmation email with a calendar file, from the event owner's mailbox (customizable per event).
- Add co-hosts; a slot needs everyone free.

| Route | Purpose |
| --- | --- |
| `GET`/`POST /api/booking` | List or create your events |
| `PATCH`/`DELETE /api/booking/[eventId]` | Update or delete |
| `PATCH /api/booking/settings` | Change username (admin) |
| `GET /api/public/booking?username=` | Public: host and events |
| `GET /api/public/booking/[eventId]?username=` | Public: open slots |
| `POST /api/public/booking/[eventId]?username=` | Public: book (`{ name, email, startsAt, guestEmails?, notes? }`) |

## JMAP

**JMAP** is an open protocol for mail apps (RFC 8620, 8621). For client authors, every behaviour, limit and example is described in [JMAP clients](jmap-clients.md).

1. Create an app password under **Settings → App passwords** and pick mailboxes ([security](security.md#app-passwords)).
2. Point the client to `/.well-known/jmap`. A GET without credentials redirects to `/jmap/session`; a GET with credentials returns the session there. The discovery URL also accepts JMAP POST requests and OPTIONS preflights. If the client asks for a full session URL, copy it from **Settings → App passwords**.
3. Authenticate with Bearer, or HTTP Basic with the key as password (any username).

**Use HTTPS.** Plain HTTP works but exposes the key.

The account ID is your user ID. Each Mailflare mailbox appears as a root Mailbox (its id is the Mailflare mailbox id) with the `inbox`, `drafts`, `sent`, `archive`, `junk` and `trash` system folders as children (`role` set) and your folders next to them (`role: null`, nested through `parentId` and ordered by `sortOrder`). Root `sortOrder` is 0, system folders are 1..6 and own folders are 7 plus their stored (web app) order, so system folders always come before own folders. Folders nest up to 10 levels inside the mailbox root; the session reports `maxMailboxDepth: 11`, `maxMailboxesPerEmail: 1` and `mayCreateTopLevelMailbox: false` (create with the root mailbox or a folder as `parentId`).

| Methods | Support |
| --- | --- |
| `Mailbox/get\|query\|set\|changes` | Yes |
| `Thread/get\|changes` | Yes |
| `Email/get\|query\|set\|import\|changes` | Yes |
| `Identity/get\|set\|changes`, `EmailSubmission/get\|query\|set\|changes` | Yes; `EmailSubmission/get\|query` answer from outbound jobs |
| `Label/get\|changes\|set` | Yes, with the `https://hyprflare.app/jmap/labels` capability (`https://streil.me/jmap/labels` is a deprecated alias with the same meaning) |
| `SearchSnippet/get`, `Core/echo` | Yes |
| `Email/copy`, `Email/parse` | No |

### Mailboxes

- `Mailbox/get` returns the root mailbox, the six system folders and every folder with `parentId`, `sortOrder`, `role`, `myRights` and `totalEmails`, `unreadEmails`, `totalThreads`, `unreadThreads`. Counts are per mailbox, not subtree; root `totalThreads`/`unreadThreads` count distinct threads across the whole Mailflare mailbox, not the sum of places.
- `Mailbox/query` filters by `parentId`, `name` (substring), `role`, `hasAnyRole` and `isSubscribed`, sorts by `sortOrder` or `name`, and supports `sortAsTree` and `filterAsTree`.
- `Mailbox/set` creates, renames, moves (`parentId`) and sorts (`sortOrder`) folders and destroys them. Create accepts `#creationId` references to a mailbox created in the same call. Unknown properties on create or update give `invalidProperties` naming them (`color` is not a JMAP Mailbox property). Destroying a parent and its children in one call removes the children first. System folders and the root cannot be renamed or deleted.
- Destroy refuses a folder with children with `mailboxHasChild`, and a folder with mail with `mailboxHasEmail` unless `onDestroyRemoveEmails: true`; then the mail is moved to Trash (never deleted) and the folder is removed.
- Rights follow the mailbox permission: read-only may read; send-as and send-on-behalf may set `$seen` and keywords; full access may move/destroy mail and create, rename, sort and delete folders (`mayCreateChild`, `mayRename`, `mayDelete`).
- `Mailbox/changes` reports only mailboxes whose counts or folders actually changed, and `maxChanges` bounds the ids returned per call (`hasMoreChanges` says when to ask again with `newState`). `updatedProperties` is `["totalEmails","unreadEmails","totalThreads","unreadThreads"]` when only counts changed; otherwise `null`.

### Messages, moves and keywords

- `mailboxIds` holds exactly one mailbox id. A whole set with two ids is rejected with `tooManyMailboxes`; a patch that only removes the current id is rejected with `invalidProperties` instead of leaving the mail without a mailbox.
- A move is a patch adding the new mailbox and removing the old one, or a whole set. A patch that only adds the new mailbox moves the message there (the old one is removed), so a client that adds first and removes the old mailbox in a later request ends in the new one; the first answer carries the real `mailboxIds` when it differs from the patch.
- A move needs full access. Sent mail filed in a folder stays `sent`; received mail cannot move to Sent and sent mail cannot move to Inbox. Drafts and scheduled/never-sent mail only move to Trash and never become Sent (scheduled mail cannot be moved elsewhere); a draft in Trash keeps `$draft` and can be restored to Drafts. Moving a message into Drafts is refused.
- Moving inbound mail to or from Spam teaches the spam filter like the web app's Spam/Not spam buttons (`spam_feedback`, `spam_reputation`, audit `email.spam_feedback`): to Spam trains `spam`, from Spam to Inbox/Archive/a folder trains `ham`; Spam to Trash does not train. Setting `$junk: true` moves to Spam and trains `spam`; setting `$notjunk: true` (or `$junk: false`) moves Spam mail to Inbox and trains `ham`; neither keyword is stored.
- Labels are keywords on the Email, not Mailboxes. A keyword is 1–255 printable ASCII characters without `( ) { ] % * " \` and is returned lowercase; at most 100 keywords per message (`tooManyKeywords`). Label keywords given over REST follow the same rule, and a mailbox holds at most 500 labels (`overQuota` in JMAP, `too_many` over REST).
- A label's keyword is made from its name once (`Rechnungen 2026` → `rechnungen-2026`) and survives a rename. A non-`$` keyword that no label of the mailbox has creates a label of that name when it is written in `Email/set` create/update or `Email/import`; creating a new label this way needs full access to the mailbox (otherwise `forbidden`), while writers may add and remove labels that already exist. Removing a keyword keeps the label.
- `$seen`, `$flagged`, `$draft` and `$promotion` are derived from the message or stored flags; `$answered` and `$forwarded` are stored flags, returned in `keywords`, accepted by `Email/set` (create, whole map and patches) and `Email/import`, with the same rights as `$seen`/`$flagged`. The server also sets them on the original message when a reply or forward is handed over for sending; drafts, cancelled and failed sends mark nothing and an origin outside a mailbox the sender may use is ignored. Other unknown `$` keywords are ignored. `$junk`/`$notjunk` are the spam-training triggers above and are not stored.
- Mail in Trash and Spam keeps its labels in the database but hides them in `keywords` and filters; they return when it leaves (a draft in Trash still shows system keyword `$draft`).
- `hasKeyword`, `notKeyword`, `allInThreadHaveKeyword`, `someInThreadHaveKeyword` and `noneInThreadHaveKeyword` filter by system or label keywords including `$answered` and `$forwarded`; `Email/query` sorts by `hasKeyword`, `allInThreadHaveKeyword` and `someInThreadHaveKeyword` with a `keyword`.
- `Email/get` reports only the message's own labels (never its thread siblings'). `maxBodyValueBytes` truncates body values in UTF-8 octets without splitting a character. For a text-only message `htmlBody` repeats the text/plain part as RFC 8621 §4.1.4 describes; check part types.
- `Email/set` creates drafts, sets flags and keywords (whole map or `keywords/<keyword>` patches), moves and destroys (Trash first). Updating an immutable or unknown property gives `invalidProperties` naming it and changes nothing. A missing blob in flat or structured draft creation gives `blobNotFound` with all ids and creates nothing.
- `Email/set` create claims and removes the uploads its attachments use; `Email/import` may reuse one upload for several entries and leaves it until the 7-day raw-mail sweep. A draft with more than 10 attachments or more than the smaller of the advertised 20 MiB and the admin outgoing limit gives `tooLarge`.
- `Email/import` accepts any writable system mailbox or real folder (exactly one id), with `keywords` and `receivedAt`. Into Drafts it keeps the draft behaviour: `From` must be an allowed sender, the row is private and the raw bytes are kept under `drafts/`; importing into any other mailbox needs full access to it. Elsewhere raw bytes are kept under `imports/`. Errors: `blobNotFound`, `invalidEmail`, `invalidProperties`, `forbidden`, `tooLarge`.
- `EmailSubmission/set` sends a draft and does not destroy it unless `onSuccessDestroyEmail` asks; `onSuccessUpdateEmail` and `onSuccessDestroyEmail` are honoured in one implicit `Email/set` response after the submission response with the same call id. Moving the draft to Sent via `onSuccessUpdateEmail` leaves one message and the draft id survives; `onSuccessDestroyEmail` deletes the draft and the sent copy id survives; `emailId` is always the submitted draft id. A future `sendAt` (`maxDelayedSend: 0`), envelope hold parameters or `hold` are refused, not ignored. `EmailSubmission/get`/`query` answer from outbound jobs; `EmailSubmission/changes` returns `cannotCalculateChanges`.
- `Email/query` header filter supports only `Message-ID`, `In-Reply-To`, `References` (angle brackets and case ignored). Example: `["Message-ID", "<id@example.com>"]`. Others return `unsupportedFilter`. Unknown filter fields give `unsupportedFilter`; unknown operators or non-array conditions give `invalidArguments`. `inMailboxOtherThan` excludes only the listed Mailbox ids (drafts, folders and other mailboxes stay unless their place is listed). Size filters and `size` sort use the same UTF-8 bytes of text + HTML plus attachment sizes as `Email/get.size`, computed in SQL with a per-candidate attachment subquery (not cached). `maxObjectsInGet` is 200 for every `/get`, `maxObjectsInSet` is 100 (create+update+destroy) for every `/set`, and `maxSizeRequest` (10 MiB) also rejects chunked bodies.

### Session identity and labels capability

The Session advertises `https://hyprflare.app/jmap/server` with `{ "name": "Hyprflare", "version": "<version>" }`. The version is the version of the running Email app, because the JMAP server lives in that app. The server capability is also accepted in `using`.

The account advertises `https://hyprflare.app/jmap/labels` in session `capabilities`, `accountCapabilities` and `primaryAccounts`. The former name `https://streil.me/jmap/labels` is a deprecated second name with the same meaning, advertised in the same places and accepted in `using`. `Label/get`, `Label/changes` and `Label/set` answer `unknownMethod` unless the request lists one of those capabilities in `using`.

- A Label object is `{ id, mailboxId, name, color, keyword, sortOrder }`.
- `Label/get` returns the labels of the key's accessible mailboxes, honours `properties` (`id` always included; unknown property `invalidArguments`); `Label/changes` reports created, updated and destroyed labels.
- `Label/set` creates, renames/recolours/reorders/changes the keyword of and destroys labels (full access). Unknown properties on create or update give `invalidProperties` naming them. Creating without `mailboxId` uses the primary mailbox; an optional `mailboxId` selects another accessible mailbox. Destroying a label removes it from its messages and never deletes mail. Changing a label's keyword changes the keyword on every message carrying it and reaches `Email/changes`.
- A change of labels also advances the shared JMAP state: it reaches `Email/changes`, `Label/changes` and the event source. Flag changes (`$answered`, `$forwarded` and other stored flags) reach `Email/changes` and push the same way.

### Changes and push

- Real change lists: `Email/changes`, `Mailbox/changes`, `Thread/changes`, `Label/changes`. `*/queryChanges`, `Identity/changes` and `EmailSubmission/changes` return `cannotCalculateChanges`; query again. `EmailSubmission/get` and `/query` are answered from outbound jobs.
- `/jmap/eventsource` pushes `StateChange` events and uses the same `Authorization` authentication as `apiUrl`; no tokens are accepted in the address or query string, and browser `EventSource` needs a streaming `fetch()` because it cannot set headers. Changes become visible within about two seconds: each connected client does one cheap change-log state probe every 2 seconds (and a full state check on changes or every 30 seconds), not a message scan. One stream stops after 500 D1 queries (about 12 minutes per connected client when idle), well under the paid Workers limit of 1,000 queries per invocation; it ends cleanly and standard clients reconnect with their last state.
- `types` is a comma-separated list or `*`: the default is `Mailbox,Email,Thread`; `Label` is only included when the client asks for it (or uses `*`). Only unknown type names send no state events, only pings, and headers arrive at once even with `ping=0`. `closeafter=state` ends the response after the first state event. `ping` is the keepalive interval in seconds (default 30, minimum 10; `0` disables ping events). A failing check closes the stream cleanly.
- Upload and download use the session's URLs.

## Sign-in and security

### Password reset

| Route | Behavior |
| --- | --- |
| `POST /api/auth/password-reset/request` `{ email }` | Always `200`. Mails a 30-minute single-use link if the account is enabled and has a recovery email. |
| `POST /api/auth/password-reset/confirm` `{ token, password }` | Sets the password and signs out everywhere |

A passkey-only account that sets a password this way then needs a passkey too.

### Passkeys and two-step sign-in

| Task | Route |
| --- | --- |
| Passwordless sign-in | `POST /api/auth/passkey/options`, then `/verify` |
| Password sign-in with second step | `POST /api/auth/login` returns `{ ok, mfaRequired, challengeToken, methods }` (`passkey`, `totp`, `recovery`) |
| Finish with passkey | `/api/auth/passkey/mfa/options`, then `/verify` |
| Finish with code | `POST /api/auth/mfa/verify` |
| Manage passkeys | `/api/settings/passkeys/*` |
| Test a passkey (changes nothing) | `POST /api/settings/passkeys/check/options`, then `/verify` → `{ ok, passkeyId }` |
| Turn off authenticator | `POST /api/settings/mfa/disable` |
| Change password | `PATCH /api/settings/password` `{ currentPassword, newPassword }`, plus `stepUpToken` or `code` if a second step is required |
| Add password (passkey-only) | `POST /api/settings/password` `{ newPassword, stepUpToken, requireSecondFactor? }` |
| Remove password | `DELETE /api/settings/password` |
| Remove passkey | `DELETE /api/settings/passkeys/:id` |

- Challenges expire in 5 minutes.
- A passkey is a full second step. Recovery codes work only with the authenticator app.
- Removing the authenticator keeps your second-step rule. Removing the last passkey needs a password; without an authenticator, the second step turns off. Passkey-only accounts cannot remove it (`last_method`).
- One `password.set` grant covers the password and second-step choice; omitting the choice keeps it.
- Changing sign-in methods cancels open recovery and reset links.

### Confirm sensitive changes

These need a fresh identity check ("step-up"): `passkey.add`, `passkey.remove`, `password.set`, `password.remove`, `password.change`, `mfa.enroll`, `mfa.disable`, `mfa.codes`, `second_factor.toggle`, `profile.recovery_email`, `routing.forward`, `webhook.change`, and admin actions such as `admin.forwarding_email` and `admin.transfer_primary`.

- Get a grant from `POST /api/auth/step-up`, or `/step-up/options` + `/step-up/verify` (passkey).
- Grants work once, for one session, action, user and target. Security changes void them.
- Authenticator management and admin recovery links also accept the password (plus code if required).
- Missing or bad proof returns `401` `verification_failed`.
- `routing.forward` covers new, retargeted or re-enabled forwards to addresses outside your accessible mailboxes; any change of a forward's conditions, match mode or options counts as rematching.
- `webhook.change` covers new webhooks, URL changes, new events and re-enabling.

### Recover a lost passkey

An admin can issue a one-time enrollment link on the account page. If you are the only admin, run from a source checkout:

```bash
npm run auth:recovery-link -- admin@example.com https://mail.example.com
```

Send the 30-minute link safely. With `DATABASE_URL` it writes to the database. Without it, it prints `wrangler d1 execute DB --remote` commands. For default Docker, run the printed SQL against `mailflare.sqlite` in `DATA_DIR` with `sqlite3` on the host.

## Inbound provider endpoints

Public routes that authenticate themselves.

| Route | Checked by |
| --- | --- |
| `POST /api/inbound/resend` | Svix signature |
| `POST /api/inbound/ses?token=…` | URL token, SNS topic, message read from your bucket |
| `POST /api/inbound` | HMAC from the [relay Worker](deploy-docker.md#cloudflare-email-routing-relay) |

## Real-time updates

New mail is pushed over a WebSocket (Durable Object, `REALTIME` binding in `wrangler.jsonc`) to everyone with mailbox access. If it drops, the app reconnects and refreshes slowly meanwhile. [Vercel](deploy-vercel.md#limits) uses polling.

## Troubleshooting

| Problem | Cause | Fix |
| --- | --- | --- |
| 404 on send | Limited key without `mailboxId` | Include it |
| Keys stopped working | Password or two-step changed | Create new keys |
| `403 verification_required` | Owner forwarding change | Use the web app |
| `422 SUPPRESSED_RECIPIENT` | [Suppression list](deliverability.md) | Remove the entry or address |
| `409 MX_CONFLICT` | Other MX records | Send `replaceMx: true` |
