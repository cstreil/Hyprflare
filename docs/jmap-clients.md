# JMAP clients

What a JMAP client sees on a Hyprflare server. It assumes you know JMAP (RFC 8620, 8621) and have never seen Hyprflare. Every statement below was checked with real HTTP requests against a self-hosted Hyprflare 0.7.3 instance (Email app 1.201.0) holding invented data unless marked as updated in Email app 1.202.0. Answers and ids are real but shortened; ids and states vary per installation. Numbers that came from a measurement say how they were measured.

Hyprflare implements RFC 8620 (JMAP Core) and RFC 8621 (JMAP Mail). When the Contacts app is on, contacts implement RFC 9610 (JMAP Contacts), JSContact 1.0 (RFC 9553) and JSContact ↔ vCard (RFC 9555). Calendar support, when built and on, follows draft-ietf-jmap-calendars-36 with JSCalendar 2.0 (draft-ietf-calext-jscalendarbis-25). The Session capabilities tell a client which of these this installation offers.

Hyprflare is a mail server with **folders** (JMAP Mailboxes) and **labels** (keywords on an Email, plus a small custom JMAP capability). It is not a drop-in clone of Fastmail or Stalwart; see [Differences from Fastmail and Stalwart](#13-differences-from-fastmail-and-stalwart).

## 1. Discovery and authentication

Point a client at `https://<host>/.well-known/jmap`.

- `GET` without credentials: `301` with `Location: https://<host>/jmap/session` (no body). The session endpoint then answers `401`.
- `GET` with credentials (`Authorization` header): `200` with the Session object, answered in place (no redirect, because iOS may drop `Authorization` on redirects).
- `POST` to `/.well-known/jmap`: accepted as a JMAP API request (same as `POST /jmap/api`).
- `OPTIONS`: `204` with CORS `Access-Control-Allow-Origin: *`, `Allow-Methods: GET, POST, OPTIONS`, `Allow-Headers: Authorization, Content-Type`.
- Base URLs (`apiUrl`, `downloadUrl`, `uploadUrl`, `eventSourceUrl`) in the Session object. They use the configured public origin (`APP_URL`) when set, otherwise the request origin. Never hardcode a host, path or `streil.me`.

Unauthenticated and wrong-credential requests return `401` with body `{"error":"Unauthorized"}` and header `WWW-Authenticate: Basic realm="Mailflare JMAP", Bearer`.

### Session example (shortened)

```json
{
  "capabilities": {
    "urn:ietf:params:jmap:core": {
      "maxSizeUpload": 10485760,
      "maxConcurrentUpload": 4,
      "maxSizeRequest": 10485760,
      "maxConcurrentRequests": 4,
      "maxCallsInRequest": 32,
      "maxObjectsInGet": 200,
      "maxObjectsInSet": 100,
      "collationAlgorithms": ["i;ascii-casemap", "i;unicode-casemap"]
    },
    "https://hyprflare.app/jmap/server": {
      "name": "Hyprflare",
      "version": "1.201.0"
    },
    "urn:ietf:params:jmap:mail": {},
    "urn:ietf:params:jmap:submission": {},
    "https://hyprflare.app/jmap/labels": {},
    "https://streil.me/jmap/labels": {}
  },
  "accounts": {
    "usr_NM_egeE_BxYkO5B78duWF": {
      "name": "bob@example.com",
      "isPersonal": true,
      "isReadOnly": false,
      "accountCapabilities": {
        "urn:ietf:params:jmap:mail": {
          "maxMailboxesPerEmail": 1,
          "maxMailboxDepth": 11,
          "maxSizeMailboxName": 80,
          "maxSizeAttachmentsPerEmail": 20971520,
          "emailQuerySortOptions": [
            "receivedAt", "sentAt", "subject", "from", "to", "size",
            "hasKeyword", "allInThreadHaveKeyword", "someInThreadHaveKeyword"
          ],
          "mayCreateTopLevelMailbox": false
        },
        "urn:ietf:params:jmap:submission": {
          "maxDelayedSend": 0,
          "submissionExtensions": {}
        },
        "https://hyprflare.app/jmap/labels": {},
        "https://streil.me/jmap/labels": {}
      }
    }
  },
  "primaryAccounts": {
    "urn:ietf:params:jmap:mail": "usr_NM_egeE_BxYkO5B78duWF",
    "urn:ietf:params:jmap:submission": "usr_NM_egeE_BxYkO5B78duWF",
    "https://hyprflare.app/jmap/labels": "usr_NM_egeE_BxYkO5B78duWF",
    "https://streil.me/jmap/labels": "usr_NM_egeE_BxYkO5B78duWF"
  },
  "username": "bob@example.com",
  "apiUrl": "http://localhost:3905/jmap/api",
  "downloadUrl": "http://localhost:3905/jmap/download/{accountId}/{blobId}/{name}?type={type}",
  "uploadUrl": "http://localhost:3905/jmap/upload/{accountId}",
  "eventSourceUrl": "http://localhost:3905/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}",
  "state": "1d8acf8411d626630b00b5e8973fee4215affa7af0eb09eccf0a549fb26ecc6d"
}
```

The Session object has no separate server-name field: the server capability `https://hyprflare.app/jmap/server` carries `{ "name": "Hyprflare", "version": "<version>" }`. Its `version` is the version of the running Email app, because the JMAP server lives in the Email app. What identifies Hyprflare is that capability together with the capability set: core, mail, submission and `https://hyprflare.app/jmap/labels` (with `https://streil.me/jmap/labels` as a deprecated alias) in session and account capabilities, plus `urn:ietf:params:jmap:contacts` when Contacts is on and visible, and the calendars capabilities when calendars are visible (including the vendor capability `https://hyprflare.app/jmap/calendars`, advertised in session, account and primary-account capabilities; a client must list it in `using` to receive vendor fields); no vacation response, Sieve, quota, WebSocket or PushSubscription. The server capability and both labels capability names are accepted in `using`. Use the URLs from the Session object (`apiUrl`, `uploadUrl`, `downloadUrl`, `eventSourceUrl`) and do not parse `accountId`, mailbox ids or blob ids. The account id is the user id; `username` is the sign-in email.

The account's `https://hyprflare.app/jmap/server` capability may carry `authservId: "mx.cloudflare.net"`. It is present only when every domain that delivers into the mailboxes this key can see (their own domains and their enabled alias domains) receives through Cloudflare; otherwise the field is absent. When present, a client may trust an `Authentication-Results` header whose authserv-id is exactly `mx.cloudflare.net`, but **only its topmost occurrence** (a sender can put forged headers below it) and **only on mail newly received by this server** — imported mail keeps the sender's own headers and must not be trusted this way. This is the same provider trace the web authentication viewer and spam filter use.

The Session `state` (and every API response's `sessionState`) is a 64-character hex SHA-256 hash of the Session object without `state`: capabilities, accounts, `primaryAccounts`, `username` and URLs. It changes only when one of those changes (a capability, `authservId`, app version or account), is stable across requests and server instances, and runs no mail or area change-state query. It is **not** a data state: mail and area changes do not move it. Older Hyprflare versions (through Email app 1.201.0) returned the mail change state here; do not rely on that against old servers.

### Authentication

- Create an app password in **Settings → App passwords** (or the API) with the JMAP protocol and the mailboxes the key may use. The key is 16 alphanumeric characters, shown once. Spaces/dashes are not part of the JMAP key.
- Send it as `Authorization: Bearer <key>`, or as HTTP Basic with any username and the key as the password. The account password is never accepted (`401`).
- **Mailbox-scoped app passwords** are normal app passwords limited to the chosen mailboxes. The Session still shows the same account; `Mailbox/get` lists only the scoped mailboxes (measured: a key scoped to the primary mailbox returned 1 root + 6 system folders, and `Email/query` with a mailbox outside the scope answered `error` `invalidArguments`, "Unknown mailbox"). A key can be scoped to at most 30 mailboxes (the app-password API answered `400 {"error":"Invalid request.","code":"invalid_request"}` with 31 mailbox ids). Mailbox scoping limits mail methods only: the key still sees its own user's contacts and calendar when those areas are on. A JMAP app password, device key or API key with the `jmap` scope opens contacts and calendar without a new scope; the admin DAV switches and a `dav`-scoped app password do not matter for JMAP.
- Wrong, revoked, disabled or otherwise invalid keys: `401 {"error":"Unauthorized"}`. Ten wrong Basic guesses from one client IP were allowed (`401`) and the 11th and 12th answered `429 {"error":"Too many attempts"}` with `Retry-After: 60`. Wrong Bearer keys are not limited by that Basic guess budget.
- An API key without the `jmap` scope gets `403 {"error":"This API key does not have the jmap scope"}` (app passwords created with JMAP always have it).
- What invalidates an app password: deleting it in Settings/API (measured `401` afterwards), changing the account password or resetting it or signing out everywhere (the server deletes every key; measured `401` after a password change), and disabling or deleting the account (measured `401`). Removing a shared mailbox or changing its permission does not delete the key; the key stays valid, sees fewer/different mailboxes, and its mail data state changes (see [Synchronising](#7-synchronising)). Session `state` changes only when session metadata such as the visible capabilities or `authservId` changes.

## 2. Session limits and what happens above each

Values come from the Session object unless marked server limit. "Above" is what a real request returned on the test instance.

| Limit | Value | What happens above it |
| --- | --- | --- |
| `maxSizeUpload` | 10,485,760 bytes (10 MiB) | Upload of 10,485,761 bytes: `413`, `application/problem+json` `{"type":"urn:ietf:params:jmap:error:limit","status":413,"detail":"Upload too large","limit":"maxSizeUpload"}` |
| `maxSizeRequest` | 10,485,760 bytes | Request body over 10,485,760 bytes, whether with `Content-Length` or sent with `Transfer-Encoding: chunked` (no `Content-Length`): `400`, `application/problem+json` problem `limit`, detail `Request too large`, `limit: maxSizeRequest`. |
| `maxCallsInRequest` | 32 | 33 calls: `400` problem `limit`, detail `Too many method calls`, `limit: maxCallsInRequest`. 32 calls work. |
| `maxObjectsInGet` | 200 | `Email/get`, `Mailbox/get` or `Label/get` with 201 ids: method error `requestTooLarge` (`Email/get` with `ids: null` also gives `requestTooLarge`, "Email/get needs an explicit list of ids"; `Label/get` with `ids: null` over 200 labels gives `requestTooLarge` with a description pointing to `Label/query`). Any `/get` result that would contain more than 200 objects gives method error `requestTooLarge`. `Label/query` also returns at most 200 ids per call (`limit` defaults to and is capped at 200), so its `ids` fit a following `Label/get`. |
| `maxObjectsInSet` | 100 | Any `/set` method whose create, update and destroy entries total more than 100 (measured: `Email/set` with 101 destroy entries, and `Email/set` with 60 updates plus 41 destroys) and `Email/import` with 101 entries: method error `requestTooLarge`, nothing applied. |
| `maxConcurrentUpload` / `maxConcurrentRequests` | 4 | Advertised advisory values. Five concurrent `GET /.well-known/jmap` requests all returned `200`; no `429` was seen. |
| `maxSizeAttachmentsPerEmail` | 20,971,520 bytes (20 MiB) | Enforced as the smaller of the advertised 20 MiB and the administrator's outgoing attachment limit (`outboundAttachmentMaxMb`; default 100 MB on the test instance). Measured with three 9,000,000-byte uploads: `notCreated.d = {"type":"tooLarge","description":"Attachments exceed maxSizeAttachmentsPerEmail (20971520 bytes)"}`. When the administrator's limit is lower, the error is `tooLarge`, "Attachments exceed the administrator's N MB outgoing limit". `Email/import` applies the same limit to parsed attachments. More than 10 attachments gives `tooLarge`, "A message can include at most 10 attachments". |
| `maxMailboxesPerEmail` | 1 | Whole `mailboxIds` with two ids: `tooManyMailboxes`, "A message can only be in one mailbox". `Email/set` create with two ids: `tooManyMailboxes`. `Email/import` with two ids: `invalidProperties`, "A message belongs to exactly one mailbox". |
| `maxMailboxDepth` | 11 (the root mailbox is level 1; 10 folder levels below it) | Creating the 11th nested folder (10 folders exist below root): `invalidProperties`, `properties:["parentId"]`, "Folders can be nested at most 10 levels deep". |
| `maxSizeMailboxName` | 80 | Folder or label name longer than 80 characters: `invalidProperties`, `properties:["name"]`. |
| `maxQueryLimit` | 250 (server limit, not in Session) | `Email/query` with `limit: 1000` over 254 messages returned 250 ids and `total: 254` (measured with 251 drafts plus 3 imported messages). This is the `Email/query` limit; `Label/query` caps at `maxObjectsInGet` (200) instead. |
| `maxKeywordsPerEmail` | 100 (`tooManyKeywords`) | 101 non-`$` keywords in one `Email/set` update: `tooManyKeywords`, "A message can have at most 100 keywords". System keywords such as `$seen`, `$flagged`, `$draft`, `$promotion` count too. |
| `maxKeywordLength` | 255 | Label keyword of 255 printable ASCII characters was created; 256 characters: `invalidProperties`, `properties:["keyword"]`. |
| `maxDelayedSend` | 0 | A future `sendAt` on `EmailSubmission/set` is refused: `invalidProperties`, `properties:["sendAt"]`, "Delayed sending is not supported (maxDelayedSend is 0)". A `sendAt` at or before now is accepted and sends immediately. Envelope parameters (hold/delivery options) are refused with `invalidProperties`, `properties:["envelope"]` (see section 9). |
| Folder count | 250 per Mailbox (server limit) | 251st folder in one Mailbox: `overQuota`, "A mailbox can have at most 250 folders". |
| Label count | 500 per Mailbox (server limit) | 501st label: `overQuota`, "A mailbox can have at most 500 labels". |

Uploads are per-user blobs. `Email/import` may use one upload for several entries, in one call or in later calls; it does not consume the upload (measured: two entries sharing one blob both created, and the upload still downloaded with `200` after). A draft created with an attachment claims the upload: after the draft is created the upload download is `404` (measured). Unclaimed uploads are removed by the raw-mail sweep after **7 days** (`raw-sweeper`). Upload ids (`upl_...`) are opaque.

When the Contacts area is on it adds server limits not listed in the Session: `maxQueryLimit` 500 (returned as `limit` when clamped), 5000 cards per account, 20 MiB of card bodies per account, 1 MiB per card body (`MAX_PUT_BODY`), 191-character `uid`, 20 emails per card and an address book name of at most 255 UTF-8 octets.

## 3. Mailbox tree

A JMAP account is one Hyprflare user. Every Mailflare mailbox the user can read — personal and shared — appears as a **root Mailbox** in that one account. Each root has six system folders as children and the user's folders below it:

- Root: `id` = the Mailflare mailbox id (e.g. `mbx_ZTP_wqHcGU7Y7_rXoOGRC`), `parentId: null`, `role: null`, `sortOrder: 0`, `name` = `<displayName> <address>` when a display name is set (observed `bob <bob@example.com>` for the primary mailbox, `Sales <sales@example.com>`), otherwise the address. It is a grouping object: do not put mail in it and do not show it as a folder.
- System folders: fixed ids `<root>~inbox`, `~drafts`, `~sent`, `~archive`, `~junk`, `~trash`; fixed **English** names `Inbox`, `Drafts`, `Sent`, `Archive`, `Spam`, `Trash` (not localised), roles `inbox`, `drafts`, `sent`, `archive`, `junk`, `trash`; sortOrder 1..6 in that order (inbox 1, drafts 2, sent 3, archive 4, junk 5, trash 6); parentId = root.
- User folders: id `<root>~f~<folderId>`, `role: null`, `parentId` = root or another folder; the stored folder order is the web app's `sortOrder` (new sibling gets max stored order + 1, starting at 0) and JMAP reports `7 + stored order`, so own folders always sort after the six system folders. A new folder with the default stored order 0 has `sortOrder: 7`; one created with `sortOrder: 10` reports `17` (measured). Ids are opaque strings; the `~` separators are visible but do not parse them.

### Example (`Mailbox/get`, shortened)

```json
{
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "state": "c1:36:0113e107daa47583",
  "list": [
    {
      "id": "mbx_ZPgs3bsSRzBclH5ixDJtd",
      "name": "bob <bob@example.com>",
      "parentId": null,
      "role": null,
      "sortOrder": 0,
      "totalEmails": 4, "unreadEmails": 4,
      "totalThreads": 4, "unreadThreads": 4,
      "myRights": {
        "mayReadItems": true, "mayAddItems": false, "mayRemoveItems": true,
        "maySetSeen": true, "maySetKeywords": true, "mayCreateChild": true,
        "mayRename": false, "mayDelete": false, "maySubmit": true
      },
      "isSubscribed": true
    },
    {
      "id": "mbx_ZPgs3bsSRzBclH5ixDJtd~inbox",
      "name": "Inbox",
      "parentId": "mbx_ZPgs3bsSRzBclH5ixDJtd",
      "role": "inbox",
      "sortOrder": 1,
      "totalEmails": 4, "unreadEmails": 4,
      "totalThreads": 4, "unreadThreads": 4,
      "myRights": {
        "mayReadItems": true, "mayAddItems": true, "mayRemoveItems": true,
        "maySetSeen": true, "maySetKeywords": true, "mayCreateChild": false,
        "mayRename": false, "mayDelete": false, "maySubmit": true
      },
      "isSubscribed": true
    },
    {
      "id": "mbx_ZPgs3bsSRzBclH5ixDJtd~f~fld_H4G66hqzAby1xDNL36bby",
      "name": "Work",
      "parentId": "mbx_ZPgs3bsSRzBclH5ixDJtd",
      "role": null,
      "sortOrder": 17,
      "totalEmails": 0, "unreadEmails": 0,
      "totalThreads": 0, "unreadThreads": 0,
      "myRights": {
        "mayReadItems": true, "mayAddItems": true, "mayRemoveItems": true,
        "maySetSeen": true, "maySetKeywords": true, "mayCreateChild": true,
        "mayRename": true, "mayDelete": true, "maySubmit": true
      },
      "isSubscribed": true
    }
  ],
  "notFound": []
}
```

The same instance also had roots `Sales <sales@example.com>`, `Support <support@example.com>` (shared, read-only) and `Team <team@example.com>` (shared, full access), each with its own six system folders. A read-only shared root and its inbox had only `mayReadItems: true`; every other right was `false`. `Mailbox/get` returns all accessible mailboxes when `ids` is omitted/null; `ids` not found are listed in `notFound`.

### Rights by mailbox permission

Measured with `Mailbox/get` on a shared mailbox after switching the user's permission read-only → send_as → send_on_behalf → full_access:

| Right | read_only | send_as / send_on_behalf | full_access |
| --- | --- | --- | --- |
| `mayReadItems` | true | true | true |
| `mayAddItems` (role/folder only; false on root) | false | true | true |
| `mayRemoveItems` | false | false | true |
| `maySetSeen` | false | true | true |
| `maySetKeywords` | false | true | true |
| `mayCreateChild` | false | false | true on root and folders, false on system roles |
| `mayRename` / `mayDelete` | false | false | true on folders, false on root/system roles |
| `maySubmit` | false | true | true |

For `full_access` on a root mailbox, `mayCreateChild` is true; system roles are not valid folder parents (`mayCreateChild: false`). `send_as` may add existing labels and set flags on mail, but creating a new label or moving mail answers `forbidden` ("Creating a label needs full access to the mailbox" / "Moving mail needs full access to the mailbox").

### Order, counts and several mailboxes

- `Mailbox/query` supports filters `parentId`, `name` (case-insensitive substring), `role`, `hasAnyRole`, `isSubscribed`; sorts by `sortOrder` or `name`; `sortAsTree` and `filterAsTree`; `canCalculateChanges: false`. Without `sortAsTree`, all roots and all their children are sorted together by `sortOrder` then `name`. Root is 0, system folders are 1..6 and own folders are 7 plus their stored order, so system folders come before own folders; with `sortAsTree`, children of a parent also follow these numbers (measured children of one root: `~inbox`, `~drafts`, `~sent`, `~archive`, `~junk`, `~trash`, then the folders by stored order). Clients can render system folders in role order and custom folders by `sortOrder`; both agree.
- `filterAsTree` keeps a mailbox only if it and all ancestors match the filter; `filter: {parentId: root}` with `filterAsTree: true` returned `[]` because the root itself does not match. Use plain filter for one level.
- Counts are **per mailbox, not subtree**: moving a message into folder `Work/2026` left `Work` at `totalEmails: 0` and `2026` at 1; `Email/query` with `inMailbox: Work` also excluded the child folder (`inMailbox: 2026` returned it). Labels do not affect counts.
- Root counts include every message in that Mailflare mailbox; system/folder counts include only mail in that place. `unreadEmails` counts unread inbound mail only (outbound/sent and drafts are not unread); `totalThreads`/`unreadThreads` are exact distinct thread keys per mailbox, not a sum of per-place counts. Measured on a mailbox with 16 messages and 14 distinct threads spread across Inbox, Drafts and folders: the root reported `totalEmails: 16, totalThreads: 14, unreadThreads: 5`, while summing the per-place `totalThreads` gave 16.
- Other users' private drafts in a shared mailbox are hidden from lists, queries, `Email/get`, Thread/get and changes (measured: Bob's draft in Team's Drafts was `notFound` and absent from `Email/query` for the admin, while Bob could read it).
- **What to show and hide:** show each root as an address/account heading (use its `name` and `myRights`), not as a selectable folder or move target; show the six system folders (map `role` to the UI language — never match names); show the folder tree below; hide or disable write/move/create/delete/submit actions that `myRights` denies; hide labels in Trash/Spam; do not show mailboxes absent from `Mailbox/get` (the key is mailbox-scoped or access is absent).

## 4. Folders

Folders are Mailboxes with `role: null`. Create, rename, move, reorder and destroy them with `Mailbox/set`; `#creationId` references work in `create`/`update`/`destroy`, including a child created under a folder created in the same call.

```text
Mailbox/set {
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "create": {
    "f1": {"name": "Work", "parentId": "mbx_ZPgs3bsSRzBclH5ixDJtd", "sortOrder": 10},
    "f2": {"name": "2026", "parentId": "#f1", "sortOrder": 0},
    "f3": {"name": "Invoices", "parentId": "mbx_ZPgs3bsSRzBclH5ixDJtd", "sortOrder": 5}
  }
}
```

Response `created.f1` (shortened, real):

```json
{
  "id": "mbx_ZPgs3bsSRzBclH5ixDJtd~f~fld_H4G66hqzAby1xDNL36bby",
  "name": "Work",
  "parentId": "mbx_ZPgs3bsSRzBclH5ixDJtd",
  "role": null,
  "sortOrder": 17,
  "totalEmails": 0, "unreadEmails": 0, "totalThreads": 0, "unreadThreads": 0,
  "myRights": {
    "mayReadItems": true, "mayAddItems": true, "mayRemoveItems": true,
    "maySetSeen": true, "maySetKeywords": true, "mayCreateChild": true,
    "mayRename": true, "mayDelete": true, "maySubmit": true
  },
  "isSubscribed": true
}
```

`created.f2.parentId` was `mbx_ZPgs3bsSRzBclH5ixDJtd~f~fld_H4G66hqzAby1xDNL36bby` (creation reference resolved), and `created.f2.sortOrder` was 7 for stored order 0; `created.f3` had `sortOrder: 12` for stored order 5.

- **Rename / move / sort:** `update: {id: {name, parentId, sortOrder}}`; response `updated` has the id mapped to `null`. Moving a folder moves its subtree; setting a parent inside its own subtree gives `invalidProperties`, `properties:["parentId"]`, "A folder cannot be moved into its own subtree". Moving a folder to a unique parent worked (`updated` null).
- **Name rules:** trimmed, 1–80 characters; unique among siblings ignoring case; the same name under another parent is allowed. Errors: `invalidProperties` `properties:["name"]` (description "A folder with that name already exists" for a duplicate, none for empty/too long).
- **Sort:** `sortOrder` is an integer from 0 to 2^31-1; negative or fractional gives `invalidProperties`, `properties:["sortOrder"]`. The value is stored as the web app order; JMAP returns `7 + stored order` for folders (system folders stay 1..6), so writing 10 returns 17.
- **Role:** creating or updating `role` to a non-null value gives `invalidProperties`, `properties:["role"]`. System folders and the root cannot be changed (`forbidden`, "System mailboxes cannot be changed") or destroyed (`forbidden`); a root `parentId` is invalid for folders.
- **Parent errors:** missing `parentId`: `invalidProperties`, `properties:["parentId"]`; unknown parent folder: same with "Unknown parent folder"; a system role as parent: same with "Folders live under a mailbox or another folder"; self: "A folder cannot be inside itself".
- **Unknown properties:** creating or updating an unknown property (for example `"color": "#ff0000"`) gives `invalidProperties` with `properties` naming it (measured `properties:["color"]`) and creates nothing; only standard Mailbox properties (`name`, `parentId`, `sortOrder`, `role`, `isSubscribed`) are accepted. Folder colours are not part of JMAP.
- **Permissions:** creating/moving/renaming/sorting/deleting folders needs `full_access` to the mailbox; otherwise `forbidden`. `mayCreateChild` reflects this. Create under the root mailbox id or a folder id (never under a role id). A key without full access can still read folders.
- **Delete a folder:** `destroy: [id]`.
  - With children: `mailboxHasChild`, "mailboxHasChild" — even when `onDestroyRemoveEmails: true`.
  - With mail and no flag: `mailboxHasEmail`. With `onDestroyRemoveEmails: true`: the folder is removed and its mail is moved to **Trash** (never deleted). Verified: after destroying a folder with `onDestroyRemoveEmails: true` the message had `mailboxIds: {"mbx_...~trash": true}` and `folderId` cleared.
  - Parent and children in one `destroy` list: the server destroys children before parents regardless of list order; both appear in `destroyed` in request order, `notDestroyed` empty.
  - Unknown id: `notFound`.
- **Limits:** at most 250 folders per Mailbox (`overQuota`, measured with 250 created then a 251st rejected; all 250 deleted in three requests of 100); nesting at most 10 folder levels below the root (`maxMailboxDepth: 11`; 11th folder rejected with `invalidProperties`, `["parentId"]`, "Folders can be nested at most 10 levels deep"); name max 80; sibling names unique ignoring case.
- Deleting a folder moves its mail to Trash, not Archive (the web UI can choose Archive; the JMAP `Mailbox/set` has no such choice).

## 5. Moving mail

A message is in exactly **one** Mailbox (`maxMailboxesPerEmail: 1`). Moving is `Email/set` updating `mailboxIds`; it needs `full_access` to the Mailflare mailbox containing the message. A message cannot move to another Mailflare mailbox in the same account (`invalidProperties`, `properties:["mailboxIds"]`, "Messages cannot move between accounts' mailboxes"), even for the same user (measured moving a primary-mailbox message to the Sales mailbox).

Mailbox ids contain `~`. In `mailboxIds/<id>` patch keys, treat the id as a JSON Pointer token: escape `~` as `~0` (values stay unescaped). This worked:

```text
Email/set {
  "accountId": "usr_NM_egeE_BxYkO5B78duWF",
  "update": {
    "msg_9408974da05b2837db4d7817f39dc046c11ae7eaf98aeccf5dfd3875ea6615b6": {
      "mailboxIds/mbx_ZTP_wqHcGU7Y7_rXoOGRC~0inbox": false,
      "mailboxIds/mbx_ZTP_wqHcGU7Y7_rXoOGRC~0f~0fld_IKWTstvLqko99TqG04Ghd": true
    }
  }
}
```

Response (shortened):

```json
{
  "accountId": "usr_NM_egeE_BxYkO5B78duWF",
  "oldState": "c1:585:1ba9e397d19fc722",
  "newState": "c1:589:1ba9e397d19fc722",
  "updated": {"msg_9408974da05b2837db4d7817f39dc046c11ae7eaf98aeccf5dfd3875ea6615b6": null},
  "notUpdated": {}
}
```

Forms that work:

1. **Patch add + remove in one update** (above): `updated[id]` is `null`; `Email/get` then shows the target mailbox.
2. **Patch only adding the target**: the server treats it as a move and removes the old id to keep one. `updated[id]` is not null but reports the real value:
   ```json
   "updated": {
     "msg_9408974da05b2837db4d7817f39dc046c11ae7eaf98aeccf5dfd3875ea6615b6": {
       "mailboxIds": {"mbx_ZTP_wqHcGU7Y7_rXoOGRC~f~fld_L935_66p_YF1S6pnG4uBv": true}
     }
   }
   ```
   A client that adds first and removes the old id in a second request ends in the new mailbox (measured: first request returned the corrected `mailboxIds`, second request updating the old id answered `updated[id]: null`, and the message stayed in the target). Remove-only first is refused: `invalidProperties`, `properties:["mailboxIds"]`, "A message belongs to at least one mailbox; add the new mailbox in the same patch or an earlier request".
3. **Whole set**: `update: {id: {"mailboxIds": {targetId: true}}}`; `updated[id]: null`. Two ids in the whole set: `tooManyMailboxes`, "A message can only be in one mailbox". Mixing whole `mailboxIds` and `mailboxIds/...` entries in one update: `invalidPatch`, "Do not set mailboxIds and a mailboxIds entry in one update".
4. **Undo:** JMAP has no undo token/endpoint; answers contain no undo property. A client undoes by moving back (same forms). Moves are final immediately.

Refusals and exact errors:

| Action | Error |
| --- | --- |
| Move to root mailbox id | `invalidProperties`, `["mailboxIds"]`, "Choose a folder or system mailbox" |
| Unknown folder in this mailbox | `invalidProperties`, `["mailboxIds"]`, "Unknown folder" |
| Mailbox outside the key's scope/account | `invalidProperties`, `["mailboxIds"]`, "Unknown mailbox" |
| Other Mailflare mailbox of same account | `invalidProperties`, `["mailboxIds"]`, "Messages cannot move between accounts' mailboxes" |
| Permission read_only / send_as / send_on_behalf | `forbidden` ("Moving mail needs full access to the mailbox") |
| Received mail to Sent | `invalidProperties`, `["mailboxIds"]`, "Received mail cannot be moved to Sent" |
| Sent mail to Inbox / Spam | `invalidProperties`, `["mailboxIds"]`, "Sent mail cannot be moved to Inbox" / "Sent mail cannot be moved to Spam" |
| Anything to Drafts | `invalidProperties`, `["mailboxIds"]`, "Mail can only be created in Drafts" |
| Draft to Inbox/Archive/folder | `invalidProperties`, `["mailboxIds"]`, "Drafts can only be moved to Trash" |
| Draft from Trash to Inbox/Archive/folder | `invalidProperties`, `["mailboxIds"]`, "A draft in Trash can only be restored to Drafts" |
| Draft from Trash to Drafts | allowed: restores the draft (status `draft`, private draft, `$draft` again) |
| Whole `mailboxIds` with 2 ids | `tooManyMailboxes`, "A message can only be in one mailbox" |

The message status follows the place:

- **Sent mail** (imported into Sent, or the sent copy of a submission) can go to a folder, Archive or Trash. A sent message filed in a folder keeps its sent direction/status (`mailboxIds` Bills, keywords `$seen`); moving Archive/Trash mail back to a folder or Sent comes back as sent. Sent → Inbox and Sent → Spam are refused as above.
- **Drafts** (status `draft`) can only move to Trash. In Trash the draft keeps `$draft`: `Email/get` shows `mailboxIds: {"mbx_...~trash": true}` and keywords `{"$seen": true, "$draft": true}` (measured), and `Email/query` with `hasKeyword: "$draft"` still finds it. Moving it back to Drafts restores it (`updated[id]: null`; status `draft`, keywords `$seen` and `$draft`); moving it anywhere else answers "A draft in Trash can only be restored to Drafts". `Email/set` destroy of a draft deletes it permanently (from Drafts or Trash).
- **Trash and restore:** moving received mail to Trash clears its folder (`folderId`) and mailbox move back to Inbox or a folder works (`status` becomes received or sent by direction). `Email/set` destroy of a received message only moves it to Trash (`destroyed` lists it; `Email/get` shows Trash); destroying it again from Trash deletes the row and a later destroy gives `notFound`.
- **Archive:** received mail to Archive (`~archive`) and back to Inbox worked.
- **Spam:** moving to `~junk` changes the place to junk (`mailboxIds: {"mbx_...~junk": true}`); labels (non-`$` keywords) are hidden while there and come back when restored. `$promotion` is a derived system keyword and was still shown in Spam. **The server learns like the web app's Spam/Not spam buttons:** moving an inbound message to Spam calls `applySpamFeedback(..., "spam")` and writes the same `spam_feedback` (classification `spam`), `spam_reputation` (sender email `spam_count: 1`, `ham_count: 0`) and `email.spam_feedback` audit rows; measured from 0 rows before to 1 of each after. Moving it from Spam to Inbox, Archive or a folder writes `spam_feedback` `ham` and updates the reputation (`spam_count: 0, ham_count: 1`); moving Spam to Trash does not train. Setting `keywords/$junk: true` on an inbound message moves it to Spam and trains `spam`; setting `keywords/$notjunk: true` (or `$junk: false`) on Spam mail moves it to Inbox and trains `ham`; neither keyword is stored or turned into a label.
- **Bulk:** one `Email/set` update can contain many message ids; all three moved in one call with `updated` mapping each id to `null`. `Email/set` enforces `maxObjectsInSet: 100` (create + update + destroy combined): a call with 101 entries returns method error `requestTooLarge` and changes nothing; batch at 100 or fewer.
- **Conversations:** moving one message leaves the others where they are. Measured on a two-message thread (`welcome-1@external.test`): moved one message to folder Bills, `Thread/get` still returned both `emailIds` (`msg_dca145...`, `msg_c4b69ab...`) and the other stayed in Inbox. `Email/query` with `collapseThreads: true` returned one row for the thread. A client that shows threads must move/label **every message id** of the thread (one `Email/set` update with all ids); moving only the thread's representative message moves one message. Querying a folder with `inMailbox` returns only mail directly in that folder, not subfolders.

## 6. Labels

Labels are **keywords on the Email**, not Mailboxes. A label belongs to one mailbox, has a name and a colour, does not nest, and is attached to single messages (never automatically to thread siblings). A message can have any number of labels; moving mail never changes labels, and labelling never moves mail.

Hyprflare advertises the capability `https://hyprflare.app/jmap/labels` in the Session and account capabilities. The former URI `https://streil.me/jmap/labels` is a deprecated second name with the same meaning: it is still advertised in session, account and primary-account capabilities, and either name in `using` enables the same methods. The URI is only a capability name; nothing is served at it. `Label/get`, `Label/query`, `Label/changes` and `Label/set` answer `unknownMethod` (description "This method needs the https://hyprflare.app/jmap/labels capability") unless the request's `using` includes one of those two names.

A Label object is:

```json
{
  "id": "lbl_GyYTLVbPJl1nDDOQa21DW",
  "mailboxId": "mbx_ZPgs3bsSRzBclH5ixDJtd",
  "name": "Rechnungen 2026",
  "color": "#db2777",
  "keyword": "rechnungen-2026",
  "sortOrder": 0
}
```

`mailboxId` tells which Mailflare mailbox the label belongs to; the same keyword can exist in several accessible mailboxes with different ids. `Label/get` returns labels of all accessible mailboxes (including read-only shared ones), ordered by mailbox order then `sortOrder`, name. It honours the standard `properties` argument (`id` is always included; measured `properties: ["name","mailboxId"]` returned `{"id":...,"name":...,"mailboxId":...}`); an unknown property gives `invalidArguments`. To create a label in a specific mailbox pass `mailboxId` on create; omitted it uses the primary mailbox. Unknown properties on create or update give `invalidProperties` with `properties` naming them (measured `bogus`). `Label/set` requires `full_access` to the label's mailbox (`forbidden` otherwise, including labels of a read-only shared mailbox); `Label/get` works read-only.

### Listing and paging labels: `Label/query`

`Label/query` uses the same capability and access rules as `Label/get`: it needs `https://hyprflare.app/jmap/labels` (or the deprecated name) in `using`, and a mailbox-scoped key sees only labels of its own mailboxes (read-only shared mailboxes included). It follows RFC 8620 §5.5:

- **Filter:** `mailboxId` (labels of that exposed mailbox; an unknown mailbox matches nothing) and `name` (case-insensitive substring). Fields are combined with AND. `AND`/`OR`/`NOT` filter operators (`operator`/`conditions`) are not supported and give `unsupportedFilter`, as does any unknown filter field.
- **Sort:** `[{"property":"name"}]` or `[{"property":"sortOrder"}]`, with `isAscending: false` to reverse. Both collations from the Session work: `i;unicode-casemap` (the default) and `i;ascii-casemap` (folds A–Z only); any other `collation` gives `unsupportedSort`, as does an unknown sort property. Without a sort, labels come in the same order as `Label/get`: mailbox order, then `sortOrder`, then `name` (using the same `localeCompare` comparison), with `id` as the final tie-breaker. Explicit sorts break ties with that default order and `id`.
- **Paging:** `position` (negative counts back from the end, clamped to 0), `limit` (0 returns no ids; at most 200 ids per call, so no limit or a larger limit uses 200 and is reported in the answer), and `anchor`/`anchorOffset` (start at an id in the filtered, sorted results plus an offset; an offset before the first result clamps to 0; an anchor not in the results gives `anchorNotFound`).
- **Answer:** `queryState` (the same mail `c1:` state as `Label/changes`, so it moves on label create, update and delete), `canCalculateChanges: false`, `position` (the resolved start index) and `ids`. The answer includes `limit` when the client sent no limit or more than 200; the reported `limit` is then the value used (200). `calculateTotal: true` adds `total` with the number of matching labels; without it `total` is omitted. Wrong argument types and invalid shapes give `invalidArguments`.

To read more than 200 labels, page `Label/query` and pass each page's ids to `Label/get` with a `#ids` result reference:

```text
Label/query {"filter":{"mailboxId":"mbx_ZPgs3bsSRzBclH5ixDJtd"},"sort":[{"property":"name"}],"position":0}
Label/get {"#ids":{"resultOf":"q","name":"Label/query","path":"/ids"}}
```

The second call uses the call id `q` of the query. The first answer returns at most 200 ids and includes `limit: 200` because no limit was sent. Repeat with the next `position` (`position + ids.length`) until the page has fewer ids than the returned limit (or the limit sent, or the ids are empty); `calculateTotal: true` can be added to learn the total up front. Each label is returned once across the pages. `Label/get` keeps its own order (mailbox order, `sortOrder`, name), so sort the returned labels by their position in the query's `ids` if the query order matters. `Label/get` with `ids: null` still answers `requestTooLarge` above 200 labels, with a description pointing to `Label/query`.

### Name, keyword and colour

- A label's keyword is made **once** from its name: lower case, runs of non-`a-z0-9` become `-`, leading/trailing `-` removed, fallback `label`; if the keyword is taken in that mailbox a numeric suffix is added (`Tax 2026` → `tax-2026`, `Tax_2026` → `tax-2026-2`). A rename keeps the keyword (`Rechnungen 2026` renamed to `Rechnungen 2026 Q1` kept `rechnungen-2026`). Changing the keyword with `Label/set` changes it on every message carrying the label and reports those messages in `Email/changes`.
- Keyword rules: 1–255 bytes/chars of printable ASCII (0x21–0x7E), without `( ) { ] % * " \`, must not start with `$`; normalized to lower case (sending `MiXeD-Case` stored `mixed-case`). Invalid keywords give `invalidProperties`, `properties:["keyword"]` (some with a description).
- Name: trimmed, 1–80 characters, unique per mailbox ignoring case (`invalidProperties`, `["name"]`, "A label with that name already exists"). Duplicate keyword: `invalidProperties`, `["keyword"]`, "That label keyword is already in use".
- Colour: one of `#2563eb` (default), `#7c3aed`, `#db2777`, `#dc2626`, `#ea580c`, `#d97706`, `#16a34a`, `#0d9488`. Other values: `invalidProperties`, `["color"]`, "Invalid label color". `sortOrder` is an integer 0..2^31-1 (`invalidProperties`, `["sortOrder"]`).
- Up to **500 labels** per mailbox: 501st gives `overQuota`, "A mailbox can have at most 500 labels". A message holds at most **100 keywords** counting system and label keywords: 101 gives `tooManyKeywords`, "A message can have at most 100 keywords". 255-character keyword accepted; 256 rejected.

### Examples

```text
Label/set {
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "create": {
    "l1": {"name": "Rechnungen 2026", "color": "#db2777"},
    "l2": {"name": "Urgent", "color": "#dc2626", "sortOrder": 5}
  }
}
```

```json
{
  "created": {
    "l1": {"id": "lbl_GyYTLVbPJl1nDDOQa21DW", "mailboxId": "mbx_ZPgs3bsSRzBclH5ixDJtd", "name": "Rechnungen 2026", "color": "#db2777", "keyword": "rechnungen-2026", "sortOrder": 0},
    "l2": {"id": "lbl_55BoXcdj7esTSP0BXF1mV", "mailboxId": "mbx_ZPgs3bsSRzBclH5ixDJtd", "name": "Urgent", "color": "#dc2626", "keyword": "urgent", "sortOrder": 5}
  },
  "updated": {}, "destroyed": [], "notCreated": {}, "notUpdated": {}, "notDestroyed": {}
}
```

```text
Label/changes {"accountId": "...", "sinceState": "c1:36:0113e107daa47583"}
```

```json
{
  "oldState": "c1:36:0113e107daa47583",
  "newState": "c1:39:0113e107daa47583",
  "hasMoreChanges": false,
  "created": ["lbl_GyYTLVbPJl1nDDOQa21DW", "lbl_55BoXcdj7esTSP0BXF1mV"],
  "updated": [], "destroyed": []
}
```

`Label/set` update returns `updated[id]: null`; an update to name/colour/keyword/sortOrder reported `updated: ["lbl_jCWJ5R99YYwzGe3eEYx9L"]` in `Label/changes`. `Label/set` destroy returns `destroyed: [id]`, removes the keyword from all messages (mail stays; `Email/changes` reported the affected message as `updated`), and a repeat destroy gives `notFound`. Removing a keyword from a message in `Email/set` keeps the label. Creating with an unknown property (`bogus`) returns `invalidProperties`, `properties:["bogus"]`, and creates no label (measured).

### Creating labels by keyword

A non-`$` keyword written in `Email/set` create/update/import that no label of the mailbox has creates a label of that name:

```text
Email/set {"update": {"msg_c4b69ab...": {"keywords/needs-reply": true}}}
```

→ `updated[id]: null`; `Label/get` then included `{"id":"lbl_8szfMW8CYcsrmS_e9TsYs","mailboxId":"mbx_ZPgs3bsSRzBclH5ixDJtd","name":"needs-reply","color":"#2563eb","keyword":"needs-reply","sortOrder":6}`. The created name is the keyword, truncated to 80 characters if longer (a 90-char keyword made a label named 90 `a`s truncated to 80, keyword kept 90 chars); if the name exists, a ` (2)`-style suffix is added. Creating a new label this way needs `full_access`; a `send_as` user adding an **existing** label keyword succeeded, while a new keyword returned `forbidden`, "Creating a label needs full access to the mailbox". A read-only mailbox refuses `Email/set` earlier with `forbidden`. Import into a writable mailbox also creates missing labels (key name `imported` was created).

### System keywords

- `$seen`: derived; true for read inbound mail and always for outbound mail (sent mail and drafts have `$seen: true` even if the draft's read flag was not set). `notKeyword: "$seen"` finds unread inbound mail.
- `$flagged`: stored by `Email/set` (`keywords/$flagged` true/false).
- `$draft`: derived from the row status (drafts/templates) and kept while a draft sits in Trash, so a draft there can be restored to Drafts; setting `$draft` on received mail is ignored and not returned.
- `$promotion`: derived from the message's `promotions` category when the mailbox's Promotions mode is not off (new mailboxes start in `show`). Setting or removing `$promotion` is ignored; it comes back on read. It is shown even in Spam.
- `$answered`, `$forwarded`: stored per message (in the message flags table) and returned in `keywords` by `Email/get`. `Email/set` can set or clear them through a whole `keywords` map or `keywords/<keyword>` patches, and `Email/set` create and `Email/import` accept them too; rights are the same as for `$seen` and `$flagged`. The server also sets them on the original message when a reply or forward is actually handed over for sending (web app, scheduled and queued send, assistant, MCP, public API and JMAP submission, as far as the origin is known through In-Reply-To or the draft's stored compose origin); drafts, cancelled and failed sends mark nothing, and an origin outside a mailbox the sender may use is ignored. They count toward `maxKeywordsPerEmail`, work with keyword filters and thread filters and sorts, and changes reach `Email/changes` and EventSource push.
- `$junk`, `$notjunk`: write triggers like the web app's Spam/Not spam buttons. Setting `keywords/$junk: true` moves an inbound message to Spam and teaches the spam filter `spam`; setting `keywords/$notjunk: true` (or `$junk: false`) on Spam mail moves it to Inbox and teaches `ham`. Neither is stored or returned as a keyword and neither creates a label (see section 5).
- Any other `$...` keyword is accepted and ignored silently (not stored, not reported). `hasKeyword` for such a keyword matches nothing.

`Email/set` with a whole `keywords` map replaces the flags and label keywords (omitted ones are removed); with `keywords/<keyword>` patches only those entries change. In Trash and Spam a whole keywords update keeps existing labels in the database while hiding them from the response (see below).

### Labels in Trash and Spam

Labels are kept in the database but hidden from `keywords` and from keyword filters while the message is in Trash or Spam:

```json
{"id": "msg_c4b69abe55db5f50c46984a6904d4a7e46e7e7abe9effc022f1c781d074ade69",
 "keywords": {"$seen": true, "$flagged": true},
 "mailboxIds": {"mbx_ZTP_wqHcGU7Y7_rXoOGRC~trash": true}}
```

While in Trash, `Email/query` with `filter: {"hasKeyword":"invoices"}` returned `[]`; after moving back to Inbox the same message showed `{"$seen":true,"$flagged":true,"urgent":true,"invoices":true}`. In Spam the same hiding was observed. A draft in Trash keeps the system keyword `$draft` (`{"$seen":true,"$draft":true}` measured) while its labels stay hidden. Destroying a label removes it from messages but never deletes mail.

## 7. Synchronising

### States and changes

Session `state` is a hash of the session metadata (see section 1) and must not be used as a data state. Data states are separate: mail states look like `c1:21:1ba9e397d19fc722` and are opaque; the same mail state string is shared by `Email`, `Mailbox`, `Thread` and `Label`: any message, folder, mailbox or label write advances it, and `Email/changes`, `Mailbox/changes`, `Thread/changes`, `Label/changes` all continue from the same state. It stays equal when nothing changes. The mail state also includes an access fingerprint: changing a shared mailbox permission made `Email/changes` from the old state return `cannotCalculateChanges`; restore the permission and the old state can match again, so treat states as opaque tokens and always resync after an error.

Contacts and calendars have their own area states `j:<area>:<epoch>:<seq>` (`contacts` or `calendars`), backed by the shared DAV change log (`dav_changes` / `dav_sync_state`) and kept for 30 days. The contacts token is shared by `AddressBook` and `ContactCard`; the calendars token is shared by calendar objects. Take the state for each type from its `/get` answer or `*/changes` `newState` or from EventSource `StateChange`, never from Session `state`. An area state from another area or epoch, below the 30-day pruning floor, or ahead of the log answers `cannotCalculateChanges`.

Real change methods: mail `Email/changes`, `Mailbox/changes`, `Thread/changes`, `Label/changes`; area `AddressBook/changes`, `ContactCard/changes` (and calendar `*/changes` when implemented). Return `cannotCalculateChanges`: `Email/queryChanges`, `Mailbox/queryChanges`, `EmailSubmission/queryChanges`, `Identity/changes`, `EmailSubmission/changes`, and area `*/queryChanges` such as `ContactCard/queryChanges`. `Email/query`, `Mailbox/query` and `Label/query` always return `canCalculateChanges: false`; `EmailSubmission/query` is also false.

Examples (real, shortened):

```text
Email/changes {"accountId":"usr_NM_egeE_BxYkO5B78duWF","sinceState":"c1:1778:1ba9e397d19fc722"}
```

```json
{
  "oldState": "c1:1778:1ba9e397d19fc722",
  "newState": "c1:1782:1ba9e397d19fc722",
  "hasMoreChanges": false,
  "created": [],
  "updated": ["msg_c4b69abe55db5f50c46984a6904d4a7e46e7e7abe9effc022f1c781d074ade69"],
  "destroyed": []
}
```

`maxChanges: 1` bounds the returned ids: with two changes, the first answer had `hasMoreChanges: true`, `newState` `c1:1811:...` and one `updated` id; calling again from that `newState` returned the second id and `hasMoreChanges: false`. An object created and destroyed in the same window (a draft created then destroyed without another state read) is reported in neither `created` nor `destroyed`. Invalid/old states return method error `cannotCalculateChanges`, description "The state is too old or access changed; fetch again.".

`Mailbox/changes` when only counts changed sets `updatedProperties` to the four count properties and `null` otherwise:

```json
{
  "oldState": "c1:1778:1ba9e397d19fc722",
  "newState": "c1:1782:1ba9e397d19fc722",
  "hasMoreChanges": false,
  "updatedProperties": ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"],
  "created": [],
  "updated": [
    "mbx_ZTP_wqHcGU7Y7_rXoOGRC",
    "mbx_ZTP_wqHcGU7Y7_rXoOGRC~inbox",
    "mbx_ZTP_wqHcGU7Y7_rXoOGRC~f~fld_IKWTstvLqko99TqG04Ghd"
  ],
  "destroyed": []
}
```

Folder create/rename/destroy examples had `updatedProperties: null` and put the folder id in `created`/`updated`/`destroyed` (each measured separately; create+rename+destroy in one window coalesces to nothing). `maxChanges: 1` advances one change row per page (first updated root, then inbox, …) with `hasMoreChanges: true`.

`Thread/changes` uses the thread id (in the test the root Message-ID) and reported a draft's thread as created (`created: ["msg_..."]`) and, after that draft was destroyed, as destroyed. `Label/changes` is shown in section 6 and reports labels created/updated/destroyed.

How long changes are kept: the change log is pruned by a daily job after **30 days** (`CHANGE_RETENTION_DAYS = 30`, `jmap-change-retention` job). An older state then gets `cannotCalculateChanges` from any `*/changes` call. The 30-day retention was read from the implementation, not waited out in a test.

What to do on `cannotCalculateChanges` (and for any queryChanges call): do a full resync — fetch the mailbox tree (`Mailbox/get` or `Mailbox/query`), clear saved message/thread ids, rerun the query, and replace the saved state with the new `state`/`queryState`. Do not try to merge.

### Event source

The Session lists `eventSourceUrl`. It uses the same authentication as `apiUrl`: send the same `Authorization: Bearer <key>` (or Basic with the app password) header on `GET <eventSourceUrl with types/closeafter/ping>`; no tokens belong in addresses. It answers `200`, `Content-Type: text/event-stream`, chunked, `Cache-Control: no-store`. Native browser `EventSource` cannot set an `Authorization` header, and no query-token or cookie authentication is accepted (`/jmap/eventsource?access_token=<key>` returned `401`); use `fetch()` streaming or a native HTTP client and send the same Authorization header as for `apiUrl`.

- On connect the server immediately sends `event: state` with `data`:

  ```json
  {"@type":"StateChange","changed":{"usr_NM_egeE_BxYkO5B78duWF":{"Mailbox":"c1:2021:1ba9e397d19fc722","Email":"c1:2021:1ba9e397d19fc722","Thread":"c1:2021:1ba9e397d19fc722"}}}
  ```

  Default `types` is the standard mail types (`Mailbox,Email,Thread`) plus the event types of every visible area (`AddressBook,ContactCard` when Contacts is on; calendar event types when an area provides them). `Label` is **not** included unless the client asks for it or uses `types=*`, which includes all mail types (Label too) and every visible area's types. `types=Email,Label` produced `{"Email":"...","Label":"..."}`; all requested mail types carry the same `c1:` state string, while area types carry their `j:` token and may differ. Types of a hidden area (app off, or Calendar switched off for the account) are never advertised or emitted. Unrequested areas are not probed: an explicit mail-only list such as `types=Email` performs zero area queries and loads no area; an explicit area type such as `types=AddressBook` probes only that area. Unknown type names are ignored; when `types` contains only unknown names the stream sends no state events, only pings at the requested interval, and the response headers still arrive at once even with `ping=0` (measured: `200` with `text/event-stream` headers in 0.023 s, no event bytes within 2 s). Request at least one known type to get state events.
- Changes are detected by a check every 2 seconds. Latency measured from the `Email/set` request returning until the SSE `state` event was received in three runs: **1.802 s, 1.804 s, 1.802 s**. Expect 0–2 s; coalescing can merge several changes into one event.
- `closeafter=state` ends the response after the first state event: measured 0.015 s to the event and EOF immediately on the test instance. Use it for a one-shot “wait until next change” call, then reconnect with the latest state.
- `ping` is the keepalive interval in seconds: default 30, minimum 10 for positive values, `0` disables pings. `ping=1` produced `event: ping` with `data: {"interval": 10}` after 10.011 s. `ping=0` sent no ping for 33.03 s. Default `types=Bogus` sent a ping after 30.033 s with `{"interval":30}`.
- **Query budget / closing:** a stream closes cleanly by itself after 500 database queries. Measured for mail only with a test user having 30 accessible mailboxes, `types=Email&ping=0`: the stream sent its initial state event immediately, no pings, and the server closed the response after **148.22 s** (the client read EOF). With fewer mailboxes the stream lives longer (one probe query per 5 mailboxes per 2 s tick plus full-state queries every 30 s; with 4 mailboxes that arithmetic is about 13 minutes). With requested areas, every tick runs one `dav_changes` probe for all requested areas (one indexed `max(seq)` subquery per collection, joined with `UNION ALL`); where the database supports `batch`, the mail probe statements and that area query share one batch and count as one query, otherwise the area query counts once beside the mail probe. Full state refreshes (30 s or on change) add 1–2 queries per requested visible area plus the mail scope reads. Treat EOF as normal and reconnect with the last state.

Recommended loop:

1. Keep a `lastState` per type from its `/get` answer, its `*/changes` `newState`, or EventSource `StateChange` — not Session `state` (which only describes session metadata). Area types use their own `j:` token; mail types share the `c1:` token.
2. Open the event source with `types=Email,Mailbox,Thread,Label` (or omit Label if labels are not shown) and a ping interval you tolerate (10–30 s).
3. On `event: state`, read each changed type's state; for each type call the corresponding `*/changes` with `sinceState` for that type and loop while `hasMoreChanges`, then set that type's `lastState = newState`. `Label` changes can also update `Email` keywords; call `Label/changes` and `Email/changes` if both are in use. For contacts call `AddressBook/changes` and `ContactCard/changes` with the contacts token; for calendars the matching calendar changes methods with the calendars token.
4. On `cannotCalculateChanges` do a full resync (above).
5. On EOF, network error or non-200, reconnect with exponential backoff plus jitter (e.g. 1, 2, 4, ... 60 s) and your per-type `lastState` values; the initial state event after reconnect brings you up to date. Do not skip calling `*/changes` after reconnect if a type's state differs.
6. Ignore `event: ping` except as a liveness signal. Do not run `Email/get` or `Mailbox/get` on every event; use `*/changes`.

Polling fallback (no event source, or after repeated failures): poll `Email/changes`, `Mailbox/changes`, `Thread/changes` and `Label/changes` with the last mail state, and the area `*/changes` with the last area state, every 30–60 s. Do not poll `Email/query` or `Mailbox/get` every few seconds; counts and queries scan mail. On `cannotCalculateChanges` or a missing state, do a full resync of that area/type. `*/queryChanges` cannot be used to update an id list.

## 8. Reading

`Email/get` needs an explicit `ids` array (null gives `requestTooLarge`, "Email/get needs an explicit list of ids"; more than 200 ids gives `requestTooLarge`). `properties` selects top-level fields (`id` is always returned); `header:Name` and `header:Name:asForm` are supported for `Subject`, `From`, `To`, `Cc`, `Bcc`, `Message-ID`, `In-Reply-To`, `References`, `Date` with forms `asRaw` (default, value has a leading space for the raw form), `asAddresses`, `asMessageIds`, `asDate`, `asText`; unknown headers return `null`. Example measured: `header:Subject:asText` → `"Welcome to Hyprflare"`, `header:From:asAddresses` → `[{"name":"Alice Example","email":"alice@external.test"}]`, `header:Message-ID:asMessageIds` → `["welcome-1@external.test"]`, `header:Subject` (raw) → `" Welcome to Hyprflare"`, `header:X-Unknown` → `null`.

### Bodies

Hyprflare stores parsed text and HTML plus attachments; it builds the JMAP `bodyStructure` from them rather than returning the original MIME tree. Inbound/imported messages keep the raw bytes as a blob.

```text
Email/get {
  "accountId": "usr_NM_egeE_BxYkO5B78duWF",
  "ids": ["msg_dca1453d2080b4192d62ca78926d7673e914c113932b09d8aeac52c9c4b63132"],
  "properties": ["subject","size","hasAttachment","preview","bodyStructure","textBody","htmlBody","attachments","blobId","keywords"],
  "fetchTextBodyValues": true,
  "fetchHTMLBodyValues": true,
  "maxBodyValueBytes": 20
}
```

Result (shortened): `subject: "Welcome to Hyprflare"`, `size: 172`, `hasAttachment: true`, `preview: "Hello Bob, This is the first message. Search term: pineapple. Alice"`, `bodyStructure` a `multipart/mixed` with a `multipart/alternative` (`partId: "1"` `text/plain` size 70, `partId: "2"` `text/html` size 82) plus an attachment part `{blobId:"att~att__MoK2-IaoP4Bh7Fm83naJ", size:20, name:"note.txt", type:"text/plain", disposition:"attachment"}`. `textBody` contains the text/plain part, `htmlBody` the text/html part, `attachments` the attachment part; `blobId` on the Email is `msg~msg_...`.

- Body values: request `fetchTextBodyValues`, `fetchHTMLBodyValues` or `fetchAllBodyValues`; the answer's `bodyValues` keys are partIds (`"1"`, `"2"`). Part ids are `"1"` for text/plain and `"2"` for text/html when both exist. The flags guarantee the parts of the corresponding body list; the server currently returns all available `text/*` parts whenever any fetch flag is set (measured: `fetchHTMLBodyValues: true` on a text+HTML message returned both `"1"` and `"2"`), which RFC 8621 permits as "some or all". Use the partIds from `textBody`/`htmlBody` rather than treating every `bodyValues` key as wanted.
- For a text-only message `htmlBody` contains the same `text/plain` part (`htmlBody: [{partId:"1", type:"text/plain"}]`), exactly the decomposition algorithm in RFC 8621 §4.1.4 describes. Check `type` on `htmlBody` parts before rendering HTML.
- `maxBodyValueBytes`: omitted or `0` means no truncation. When greater than zero the value is truncated to that many **UTF-8 octets** without splitting a codepoint, `isTruncated: true` when cut. Measured on a 4-character body `"äöüß"` (8 UTF-8 bytes): limit 5 → `"äö"` (`isTruncated: true`), limit 6 → `"äöü"`, limit 3 → `"ä"`, limit 8 → whole (`isTruncated: false`); an ASCII 10-character body with limit 4 returned `"abcd"` with `isTruncated: true`.
- `size` is UTF-8 bytes of text + HTML + attachment sizes (for the example 70+82+20 = 172). `preview` is the snippet with whitespace collapsed, cut to 256 characters.

### Attachments, inline files and blobs

`Email/get` `attachments` lists parts with `blobId`, `size`, `headers: []`, `name`, `type`, `charset: null`, `disposition`, `cid` (without angle brackets), `language: null`, `location: null`; `partId` is `null`.

- `hasAttachment` is true only when at least one attachment has a disposition other than `inline`. A message with only an inline image (`multipart/related` image, `disposition: "inline"`, `cid: "logo123"`, `name: "logo.gif"`) had `hasAttachment: false` while `attachments` listed the image with `blobId: "att~att_qYZZ3-bcAqxWdG5JBoXvi"`, `size: 6`, `type: "image/gif"`. `hasAttachment: true` filter matches the same rule, so inline-only messages do not match `hasAttachment: true`.
- Download with the Session `downloadUrl`: `GET /jmap/download/{accountId}/{blobId}/{name}?type={type}` with the same auth. Measured attachment download returned `200`, `Content-Type: text/plain`, `Content-Disposition: attachment; filename*=UTF-8''note.txt`, body `attachment contents\n`, `Content-Security-Policy` sandbox, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`. Wrong account id or missing blob: `404 Not found`; no auth: `401 {"error":"Unauthorized"}`.
- Blob ids are opaque: attachments `att~att_...`, raw message `msg~msg_...`, uploads `up~upl_...`. The Email's `blobId` downloads a raw `message/rfc822` copy for inbound and imported mail (exact original bytes; verified 270 bytes identical); for outbound/draft mail it rebuilds a minimal RFC 5322 message (`From`, `To`, `Subject`, `Date`, `MIME-Version`, `Content-Type`, body). Attachment blobs store the uploaded/stored content; upload blobs are readable only by the user who uploaded them: `Email/import` leaves them readable until the 7-day sweep, a draft created with one claims and removes it (`404` afterwards), and a rejected draft leaves the upload untouched.
- `SearchSnippet/get` takes `emailIds` and `filter` (`text`, `body` or `subject`); returns `{emailId, subject, preview}` with HTML-escaped text and `<mark>` around the first match. Measured with `text: "pineapple"` on the example: `subject: "Welcome to Hyprflare"`, `preview: "Hello Bob,\n\nThis is the first message. Search term: <mark>pineapple</mark>.\n\nAlice\n"`. With `subject: "Welcome"`: `subject: "<mark>Welcome</mark> to Hyprflare"`, `preview: null`. An empty filter returns escaped subject and `preview: null`; unknown ids in `notFound`. Subject escaping was verified: subject `Inline <test> & more` came back `Inline &lt;test&gt; &amp; more`, preview `See the <mark>logo</mark> inline.\n`. The excerpt is taken from the text body around the first match (not from HTML) and is not whitespace-collapsed.

### Search filters and sorts

`Email/query` filters supported:

| Filter | Behaviour / caveat |
| --- | --- |
| `inMailbox` | One Mailbox id (root, role or folder); a folder matches only direct mail, not subfolders. Unknown/out-of-scope mailbox: `invalidArguments`, "Unknown mailbox …". |
| `inMailboxOtherThan` | List of mailbox ids. A message is in exactly one Mailbox, so it matches when its place is not in the list: `[inbox]` keeps drafts, folder mail of the same mailbox and all other mailboxes while excluding Inbox (measured: 6 ids on the test account); `[inbox, drafts]` excludes both. Unknown/out-of-scope ids are ignored; an empty list matches everything. |
| `before`, `after` | ISO timestamps; `before` is exclusive, `after` inclusive, compared with `receivedAt`. |
| `minSize`, `maxSize` | Use the same `size` as `Email/get`: UTF-8 octets of text + HTML plus attachment sizes; `minSize` is inclusive, `maxSize` exclusive. Measured: the 172-byte message matched `minSize: 160` and `maxSize: 171`, and did not match `maxSize: 160`; `"äöüß"` is 8 bytes. Computed in SQL for each candidate row with a correlated subquery summing `message_attachments.size` (indexed by `message_id`): no body bytes are read into the server, but the cost grows with candidates × attachment lookup on a large mailbox, and size queries are not cached. |
| `hasKeyword`, `notKeyword` | Keyword (case-insensitive; label keywords and system keywords including `$answered` and `$forwarded`). Labels are hidden in Trash/Spam, so `hasKeyword` does not find them there. Unknown keyword matches nothing; unknown `$` keyword matches nothing. |
| `allInThreadHaveKeyword`, `someInThreadHaveKeyword`, `noneInThreadHaveKeyword` | Evaluate against every message of the thread (other users' private drafts ignored). Measured: flagged one of two thread messages; `someInThreadHaveKeyword: "$flagged"` returned both, `noneInThreadHaveKeyword: "$seen"` returned unread threads, `allInThreadHaveKeyword: "$seen"` excluded the thread with an unread peer. |
| `text` | Substring match (case-insensitive) over subject, from, to, cc, text body and snippet (not html body). |
| `body` | Substring over text body and HTML body. |
| `from`, `to`, `cc`, `bcc`, `subject` | Case-insensitive substring; `cc` matched a real Cc header; incoming Bcc headers are stripped and not stored, while draft `cc`/`bcc` values are stored and match. |
| `hasAttachment` | True only for non-inline attachments (see above); false includes inline-only. |
| `header` | `[name]` presence, `[name, value]` equality without regard to case; supported names only `Message-ID`, `In-Reply-To`, `References`; angle brackets are ignored. Measured: `["Message-ID","<WELCOME-1@EXTERNAL.TEST>"]` and `["message-id","welcome-1@external.test"]` both matched the stored lowercase id, and `["References","<WELCOME-1@EXTERNAL.TEST>"]` matched a lowercase reference. Other names: `unsupportedFilter`, "Cannot filter on the X header". Bad length: `invalidArguments`. |
| Operators | `AND`, `OR`, `NOT` trees (`{"operator":"AND","conditions":[...]}`); empty `{}` and an operator with empty `conditions` match all. An unknown filter property (for example `{"isUnread":true}`, RFC 8621 has no `isUnread` condition) gives method error `unsupportedFilter` naming the field, also inside a tree. An unknown operator (even with empty `conditions`) or a non-array `conditions` gives method error `invalidArguments`. |
| `all` fields | Filters are an AND of the fields present. `filterAsTree`/`sortAsTree` are Mailbox/query only, not Email/query. |

Sorts from `emailQuerySortOptions`: `receivedAt`, `sentAt`, `subject`, `from`, `to`, `size`, `hasKeyword`, `allInThreadHaveKeyword`, `someInThreadHaveKeyword`. Default is `receivedAt` descending; `receivedAt` and `sentAt` both sort by the stored timestamp; `size` uses the same UTF-8 bytes plus attachments expression as size filters (same correlated-subquery cost, not cached). Keyword sorts require `keyword` (`invalidArguments`, "A keyword is required to sort by hasKeyword"); an unsupported property gives `invalidArguments`, "Cannot sort by …". `collation` is accepted and ignored. Ties are broken by message id; `anchor`/`anchorOffset` with an unknown anchor gives `anchorNotFound`; negative `position` counts from the end when `calculateTotal: true`; `limit` is capped at 250; `collapseThreads: true` returns one message per thread (the first in sort order) and `total` counts collapsed threads when asked; `total` is only present with `calculateTotal: true`. `queryState` is the account state; `canCalculateChanges: false`.

## 9. Writing

### Drafts

`Email/set` create makes a draft in a **Drafts** mailbox only: `mailboxIds` must contain exactly one id `<mailbox>~drafts`; otherwise `invalidProperties`, `["mailboxIds"]`, "New messages can only be created in a Drafts mailbox" (two ids gives `tooManyMailboxes`). The key must have write access to that mailbox (read_only refuses with `forbidden` or "Unknown mailbox" depending on the path; in the test read-only shared Drafts was not writable).

Fields: `from` (required; must be an allowed sender for the selected mailbox, else `forbidden`, "Sender address does not match the selected mailbox"), `to`, `cc`, `bcc` (arrays of `{name, email}`; names optional), `subject`, `textBody`, `htmlBody`, `bodyValues`, `attachments` or `bodyStructure`, `inReplyTo`, `references`, `keywords`. Either flat body properties (`textBody`/`htmlBody`/`bodyValues`/`attachments`) or `bodyStructure`, not both: mixing gives `invalidProperties`, `["bodyStructure"]`, "Use bodyStructure or the flat body and attachment properties, not both". Supported structured shapes: `multipart/mixed` → optional `multipart/related` → `multipart/alternative` with at most two children (`text/plain`, `text/html`) and attachment children with `blobId`; other shapes give `invalidProperties`, `["bodyStructure"]`, "Unsupported or incomplete draft body structure". A missing or unknown upload blob in any form — flat `attachments` or structured `bodyStructure` — rejects the whole draft with `blobNotFound` and `notFound` listing every missing blob id, and creates nothing (no message, attachments or labels; measured flat `[{blobId:"up~upl_missing"}]` → `notCreated.d = {"type":"blobNotFound","notFound":["up~upl_missing"]}` and 0 messages; structured returns the same with all missing ids). Flat `attachments` entries need a `blobId`, otherwise `invalidProperties`, `["attachments"]`. A rejected draft leaves the uploads untouched.

Real create example (shortened):

```text
Email/set {
  "accountId": "usr_NM_egeE_BxYkO5B78duWF",
  "create": {"d1": {
    "mailboxIds": {"mbx_ZTP_wqHcGU7Y7_rXoOGRC~drafts": true},
    "from": [{"name": "Bob User", "email": "bob@example.com"}],
    "to": [{"name": "Carol", "email": "carol@external.test"}],
    "subject": "Draft test",
    "keywords": {"$seen": true},
    "textBody": [{"partId": "1", "type": "text/plain"}],
    "bodyValues": {"1": {"value": "Hello from a draft."}}
  }}
}
```

Response `created.d1`: id `msg_rhCpP2HDgen_DvFb57WpU`, `blobId` `msg~msg_...`, `threadId` = id, `mailboxIds` Drafts, `keywords: {"$seen": true, "$draft": true}`, `subject`, `from`, `to`, `cc:null`, `bcc:null`, `sentAt`/`receivedAt` now, `hasAttachment:false`, `preview`, `bodyStructure`/`bodyValues`/`textBody`/`htmlBody`/`attachments`, `size: 19`. Drafts created with `keywords` omit `$seen` if not provided, but `Email/get` still reports `$seen: true` for outbound/draft mail; `$draft` is always derived for status draft. Drafts are private: in a shared mailbox they are visible only to their author (tested with Team mailbox: admin got `notFound`/empty query; Bob saw the draft). Reply drafts join a thread when `inReplyTo`/`references` names a stored Message-ID in the same mailbox.

Destroy a draft with `Email/set destroy`: it is deleted permanently (`destroyed: [id]`; a later `Email/get` has it in `notFound`). Moving a draft to Trash keeps `$draft` (`keywords: {"$seen": true, "$draft": true}` measured); destroy from Trash deletes it, and moving it to Drafts restores it (see section 5). Unauthorized From on create: `forbidden`, "Sender address does not match the selected mailbox". More than 10 attachments: `tooLarge`, "A message can include at most 10 attachments". 101 keywords: `tooManyKeywords`. Unknown keyword creates a label if the key has full access (section 6).

`Email/set` update accepts only `keywords`/`keywords/...` and `mailboxIds`/`mailboxIds/...`. Updating an immutable property (`subject`, `from`, `to`, `bodyValues`, …) or an unknown property gives `invalidProperties` with `properties` naming it and changes nothing; measured updating `subject` returned `notUpdated[id] = {"type":"invalidProperties","properties":["subject"]}`. Returning `id` with the current value is allowed as a no-op.

### Uploads and sizes

`POST <uploadUrl>` (replace `{accountId}`) with raw bytes and `Content-Type`; optional `Content-Disposition: attachment; filename="name"` sets the file name. Response `201`:

```json
{"accountId": "usr_NM_egeE_BxYkO5B78duWF", "blobId": "up~upl_wPm...", "type": "text/plain", "size": 13}
```

Over `maxSizeUpload`: `413` problem `limit` (see section 2). Wrong account id in the URL: `404` problem `accountNotFound`. Uploads are stored per user and can be downloaded via the Session `downloadUrl` (`up~upl_...`). `Email/import` does not consume an upload: it stays readable (`200`, measured after two imports with the same blob) until the 7-day raw-mail sweep. A draft created with an attachment claims the upload; after the draft is created the upload download is `404` (measured). A rejected draft leaves the upload readable. Upload ids are `upl_...`; treat them as opaque.

Draft attachments: up to 10 per message. The effective size limit is the smaller of the advertised `maxSizeAttachmentsPerEmail` (20,971,520 bytes) and the administrator's outgoing attachment limit (`outboundAttachmentMaxMb`; default 100 MB on the test instance, old stored 25 maps to 100). Exceeding it gives `tooLarge`: measured with three 9,000,000-byte uploads (> 20 MiB) → `notCreated.d = {"type":"tooLarge","description":"Attachments exceed maxSizeAttachmentsPerEmail (20971520 bytes)"}`; if the administrator set a lower limit the description is "Attachments exceed the administrator's N MB outgoing limit". A draft with a 14-byte uploaded file returned attachment `blobId: "att~att_...", size: 14, name: "up.txt", type: "text/plain", disposition: "attachment"` and `hasAttachment: true`, `size: 16` (body 2 + 14; measured).

### Email/import

Upload a `message/rfc822` blob, then `Email/import`:

```text
Email/import {
  "accountId": "usr_NM_egeE_BxYkO5B78duWF",
  "emails": {
    "i1": {
      "blobId": "up~upl_wbi445fFY9ncsy6dLiFQo",
      "mailboxIds": {"mbx_ZTP_wqHcGU7Y7_rXoOGRC~f~fld_IKWTstvLqko99TqG04Ghd": true},
      "keywords": {"$seen": true, "imported": true},
      "receivedAt": "2026-01-02T03:04:05Z"
    }
  }
}
```

Response (shortened): `created.i1 = {id: "msg_J6YWwvZHORWXaTnwCwxyS", blobId: "msg~msg_...", threadId: "imported-1@external.test", size: 37}`. The resulting Email was in folder Bills, `keywords: {"$seen": true, "imported": true}` (the missing label `imported` was created), `receivedAt: 2026-01-02T03:04:05.000Z`, `from`/`to`/`subject`/`messageId` parsed from the MIME, `preview` from the body. The original raw bytes are served by the message `blobId` download (270 bytes identical to the upload). `receivedAt` accepts an ISO date or epoch numbers (seconds or milliseconds) and falls back to the message Date/now when unusable. Missing `keywords`/`receivedAt` are allowed.

Targets: any writable system Mailbox or user folder; target must be exactly one id. Into **Drafts** it behaves like a draft (authorized From, private draft, raw kept under drafts); importing into any other target needs `full_access` to that mailbox, otherwise the writable check returns `invalidProperties`, `["mailboxIds"]`, "Unknown mailbox" for read-only (a send_as mailbox would reach the `forbidden`, "Importing into this mailbox needs full access" check). Into Sent/Archive/Junk/Trash/Inbox maps to that system folder; a folder maps to the folder with status received. Two ids: `invalidProperties`, `["mailboxIds"]`, "A message belongs to exactly one mailbox". Root account id: `invalidProperties`, `["mailboxIds"]`, "Choose a folder or system mailbox". Unknown folder: `invalidProperties`, `["mailboxIds"]`, "Unknown folder".

Errors are per-entry in `notCreated`: missing/invalid/unknown `blobId` → `blobNotFound` ("blobId must name an upload from this account" or "No such upload"); empty blob → `invalidEmail`, "The blob is empty"; no From header → `invalidEmail`, "The message has no From header"; unauthorized From in Drafts → `forbidden`, "Sender address does not match the selected mailbox"; more than 100 entries → method error `requestTooLarge`; parsed attachments over the advertised 20 MiB or more than 10 → `tooLarge`. One upload may be used for several entries in the same call or later calls: measured importing the same blob into Inbox and a folder created two emails with identical raw bytes, and the upload still downloaded `200`; it remains until the 7-day raw-mail sweep. A draft created from an upload claims it and removes it (`404` after).

### Identities

`Identity/get` returns one Identity per sendable address of every mailbox with permission other than read_only. In the test account: `bob@example.com` (primary), `sales@example.com`, `team@example.com`; the read-only `support@example.com` had no Identity. Fields: `id` = `<mailboxId>~<address>` (e.g. `mbx_ZTP_wqHcGU7Y7_rXoOGRC~bob@example.com`), `name` = mailbox displayName (or empty), `email`, `replyTo: null`, `bcc: null`, `textSignature: ""`, `htmlSignature: ""`, `mayDelete: false`. `state` is the literal string `"identities"` and does not advance with mail. `Identity/set` returns `forbidden` for create/update/destroy; `Identity/changes` returns `cannotCalculateChanges`.

### Submissions

`EmailSubmission/set` sends a draft. A successful send creates a fresh Sent message and an outbound job; the draft is not destroyed unless the client asks in `onSuccessDestroyEmail` (RFC 8621 §7.5).

```json
{
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "create": {
    "s1": {"emailId": "msg_QZN-Dmho-FURCGj6e6SHL", "identityId": "mbx_ZPgs3bsSRzBclH5ixDJtd~bob@example.com"}
  }
}
```

Without `onSuccessUpdateEmail` / `onSuccessDestroyEmail` the response has just the `EmailSubmission/set` method response (measured, shortened):

```json
["EmailSubmission/set", {
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "oldState": "c1:129:0113e107daa47583",
  "newState": "c1:135:0113e107daa47583",
  "created": {"s1": {
    "id": "job_QYVPbOg5gc_HdrIrkorJX",
    "identityId": "mbx_ZPgs3bsSRzBclH5ixDJtd~bob@example.com",
    "emailId": "msg_QZN-Dmho-FURCGj6e6SHL",
    "threadId": "msg_QZN-Dmho-FURCGj6e6SHL",
    "envelope": null,
    "sendAt": "2026-12-31T01:31:03.058Z",
    "undoStatus": "final",
    "deliveryStatus": null,
    "dsnBlobIds": [], "mdnBlobIds": []
  }},
  "updated": {}, "destroyed": [], "notCreated": {}, "notUpdated": {}, "notDestroyed": {}
}, "s1"]
```

- The submission `id` is the **outbound job id** (`job_...`). `emailId` is the **submitted draft id** (RFC 8621 §7.5), not the sent copy id; `threadId` is the draft's/resolved thread id. `sendAt` is now; `undoStatus` is always `"final"` (no unsend support); `deliveryStatus` is `null`; `dsnBlobIds`/`mdnBlobIds` are empty. `createdIds` maps the creation id to the submission id.
- The draft **stays** as a draft when neither `onSuccess*` argument names it, and a separate sent copy appears in Sent. Both `Email/get` answers then exist (measured: draft still in Drafts; sent copy in Sent).
- **Sent copy:** a fresh message appears in the identity mailbox's Sent folder with `mailboxIds: {"<mailbox>~sent": true}`, `keywords: {"$seen": true}`, same From/To/Cc/Bcc/subject/body/attachments, a server-minted `messageId`, `inReplyTo`, and the thread id. Measured for subject `Submit Bcc test`, `cc@external.test`, `bcc@external.test`: `from: [{"name":"Bob User","email":"bob@example.com"}]`, `to: [{"name":"Carol","email":"carol@external.test"}]`, `cc: [{"name":null,"email":"cc@external.test"}]`, `bcc: [{"name":null,"email":"bcc@external.test"}]`, `messageId: ["3e8cfdfc-76c6-4eb3-b91d-e6498e0b191d@example.com"]`; the Bcc address was in the sent copy and in the provider payload (`"bcc":["bcc@external.test"]`), so Bcc is preserved, not stripped. Sending from a shared mailbox with full_access works using its identityId and creates the copy in that mailbox's Sent folder.
- **`onSuccessUpdateEmail`** is keyed by EmailSubmission id; for create use `#creationId` (the draft id is accepted too). The patch is applied to the submitted Email by one implicit `Email/set` call returned right after the submission response with the **same method call id**; it accepts the same `mailboxIds`/`keywords` patches as `Email/set`. In the common case of moving the draft to Sent and removing `$draft`, the server folds its new sent copy into the draft: exactly one message remains, the **draft's id survives** in Sent with no duplicate sent copy, `providerMessageId`/`threadId`/body are taken from the sent copy, the sent copy's attachment rows (including inline `cid` parts) are moved onto the draft so the draft's attachments stay, large-file download links keep working and point to a file that lives as long as the Sent message, and read-receipt tokens follow the surviving message; the implicit `Email/set` answers `updated: {draftId: null}` (measured: message count before 16 and after 16; draft id now has `mailboxIds: {"<mailbox>~sent": true}`, `keywords: {"$seen": true}`). Example full response pair (shortened):

```json
{
  "methodResponses": [
    ["EmailSubmission/set", {
      "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
      "oldState": "c1:179:0113e107daa47583",
      "newState": "c1:192:0113e107daa47583",
      "created": {"s": {
        "id": "job_c8Ad6Jp3cbUwqJDPP_H84",
        "identityId": "mbx_ZPgs3bsSRzBclH5ixDJtd~bob@example.com",
        "emailId": "msg_UatFak7onjqaitIWcIBdU",
        "threadId": "msg_UatFak7onjqaitIWcIBdU",
        "envelope": null, "sendAt": "2026-12-31T01:32:07.812Z",
        "undoStatus": "final", "deliveryStatus": null, "dsnBlobIds": [], "mdnBlobIds": []
      }},
      "updated": {}, "destroyed": [], "notCreated": {}, "notUpdated": {}, "notDestroyed": {}
    }, "sub"],
    ["Email/set", {
      "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
      "oldState": "c1:185:0113e107daa47583",
      "newState": "c1:192:0113e107daa47583",
      "created": {}, "updated": {"msg_UatFak7onjqaitIWcIBdU": null}, "destroyed": [],
      "notCreated": {}, "notUpdated": {}, "notDestroyed": {}
    }, "sub"]
  ]
}
```

  Other patches (labels, flags, moving to Trash) are applied to the draft normally and reported as `updated`/`notUpdated`. Moving the draft to a mailbox other than Sent or Trash this way still fails with the draft move rules ("Drafts can only be moved to Trash") and appears in `notUpdated`; the sent copy remains.
- **`onSuccessDestroyEmail`** lists EmailSubmission ids (`#creationId`, submission id, or the draft id). The submitted draft is destroyed permanently and the server's new sent copy **survives** with its own id in Sent; the implicit `Email/set` answers `destroyed: [draftId]`. The created submission still reports `emailId: draftId`; `EmailSubmission/get` keeps returning it, while `Email/get` on it gives `notFound` (RFC 8621 §7.5 allows destroying the Email after submission).

```json
["Email/set", {
  "accountId": "usr_PcEKvIQZzIUbUGFqSAcyV",
  "oldState": "c1:201:0113e107daa47583",
  "newState": "c1:204:0113e107daa47583",
  "created": {}, "updated": {}, "destroyed": ["msg_MYYcJK0CMXaIWQ7uqokbJ"],
  "notCreated": {}, "notUpdated": {}, "notDestroyed": {}
}, "sub2"]
```

  If both arguments name the draft, destroy wins and no update is applied. No implicit `Email/set` response is returned when neither argument asks for a change.
- **IDs:** `EmailSubmission.emailId` is always the submitted draft id. With `onSuccessUpdateEmail` moving to Sent, that draft id survives as the single sent message. With `onSuccessDestroyEmail`, the draft id goes and the new sent copy id (discoverable via `Email/changes`/`Email/query` in Sent) survives. Without either, the draft id stays in Drafts and a separate sent copy id exists in Sent.
- **`EmailSubmission/get` and `/query`** answer from the account's outbound jobs (`outbound_jobs`, failed attempts excluded), only for mailboxes the key can read (a mailbox-scoped app password does not see submissions of the account's other mailboxes; message lookups are batched, so more than 100 sends work on D1 too). Each object has `id` = job id, `identityId`, `emailId` = submitted draft id (recorded in the job payload; for jobs started outside JMAP the sent message id), `threadId`, `envelope: null`, `sendAt` = job scheduled/creation time, `undoStatus: "final"`, `deliveryStatus: null`, empty `dsnBlobIds`/`mdnBlobIds`. Measured `EmailSubmission/get {ids:[id,"missing"]}` returned the object and `notFound: ["missing"]`. `/query` supports filter conditions `identityIds`, `emailIds`, `threadIds`, `undoStatus`, `before`, `after` (unknown fields give `unsupportedFilter`), sorts by `emailId`, `threadId` or `sentAt` (also `sendAt`; default `sentAt` descending), `position`/`limit`/`anchor`/`anchorOffset` and always includes `total`; `canCalculateChanges: false`. `EmailSubmission/changes` and `/queryChanges` return `cannotCalculateChanges`. Because failed sends are not submissions and every successful outbound job (including sends started from the web app) is listed, treat the list as server-side submission history, not only items created over JMAP.
- **No delayed sending or hold:** `maxDelayedSend: 0`. A future `sendAt` is refused, not ignored: `notCreated.s = {"type":"invalidProperties","properties":["sendAt"],"description":"Delayed sending is not supported (maxDelayedSend is 0)"}` and nothing is sent (measured). A `sendAt` at or before now is accepted and sends immediately. Envelope parameters (`mailFrom`/`rcptTo` `parameters` such as `HOLDUNTIL` or FUTURERELEASE) are refused with `invalidProperties`, `properties:["envelope"]`, "Envelope parameters (hold or delivery options) are not supported"; a top-level `hold: true` is refused with `invalidProperties`, `properties:["hold"]`, "Holding a submission is not supported". There is no `undoStatus` other than `final`; updating `undoStatus` to `"canceled"` gives `notUpdated[id] = {"type":"cannotUnsend","description":"Submissions cannot be unsent"}`.
- **Possible refusals:**
  - Draft opened for review as an AI draft: `notCreated.s = {"type":"forbidden","description":"Review and confirm this AI draft in Mailflare before sending"}` (role refusal; draft stays).
  - Recipient on the sending domain's suppression list when suppression mode is `enforce`: `notCreated.s = {"type":"invalidRecipients","description":"These addresses bounced or reported spam: blocked@external.test","invalidRecipients":["blocked@external.test"]}`; draft stays. In the default `off` mode the same list did not block the send (measured: a submission to `blocked@external.test` succeeded until the admin switched `/api/deliverability/settings` to `enforce`).
  - No recipients: `forbidden`, "At least one recipient is required".
  - Missing `emailId`: `invalidProperties`, `["emailId"]`; non-draft/unknown/other mailbox draft: `invalidProperties`, `["emailId"]`, "Not a draft of this account"; missing/bad/read-only `identityId`: `invalidProperties`, `["identityId"]`.
  - Other send failure: `forbidden` with the error message (e.g. sending provider not set up).
  - `update`/`destroy` in `EmailSubmission/set`: `notUpdated`/`notDestroyed` `forbidden` (except `undoStatus: "canceled"` → `cannotUnsend`).
- Sending a draft created in the same JMAP request works using the creation id as `emailId: "#draftNew"`; the response array then has the `Email/set` create response, `EmailSubmission/set`, and (only if `onSuccess*` asks for a change) the implicit `Email/set` response.

## 10. Not supported

Requests for these methods return method error `unknownMethod` (no description unless noted). Adding an unimplemented `urn:ietf:params:jmap:*` capability to `using` is accepted and the method call fails with `unknownMethod`; a capability outside the JMAP namespace (e.g. `com.example.unknown`) fails the whole request with `400` problem `unknownCapability`, detail the URI.

| Feature | Request result |
| --- | --- |
| Vacation responder | `VacationResponse/get`, `VacationResponse/set` → `unknownMethod`; no vacationresponse capability |
| Sieve | `Sieve/get`, `Sieve/set` → `unknownMethod`; no sieve capability |
| Quota | `Quota/get` → `unknownMethod`; no quota capability |
| WebSocket push | No WebSocket capability; `/jmap/ws`, `/ws`, `/jmap/websocket` → `404` |
| PushSubscription | `PushSubscription/get`, `PushSubscription/set` → `unknownMethod`; no push capability |
| `Email/copy` | `unknownMethod`, description `"Email/copy is not supported"` |
| `Email/parse` | `unknownMethod`, description `"Email/parse is not supported"` |
| Contacts over JMAP | Available when the Contacts app is on and visible: `urn:ietf:params:jmap:contacts` (RFC 9610), `AddressBook/*` and `ContactCard/*`; no contacts capability when the app is off or not built, where those methods answer `unknownMethod` |
| Calendars over JMAP | Hidden with `calendarEnabled:false` or app off; when an area provides it, its methods answer `accountNotSupportedByMethod` while hidden and `unknownMethod` only when the app is off/not built |
| Unknown method | any other name → `unknownMethod` |
| Identity changes/set | `Identity/changes` → `cannotCalculateChanges`; `Identity/set` → `forbidden` |
| Submission changes | `EmailSubmission/changes` → `cannotCalculateChanges`; `EmailSubmission/get`/`query` work from outbound jobs (section 9) |
| Query changes | `Email/queryChanges`, `Mailbox/queryChanges`, `EmailSubmission/queryChanges` → `cannotCalculateChanges` |

**Contacts and calendars also sync over CardDAV and CalDAV.** Contacts over JMAP is separate from the admin DAV switches: it is present in the Session whenever the Contacts app is built and on (and the account can reach it), and a `jmap`-scoped app password, device key or API key opens it without a new scope. An administrator controls DAV in **Admin → General** ("Calendar and contacts sync" / CardDAV switch); `GET /api/app-passwords` then shows `availableProtocols: ["jmap","dav"]` and `dav.enabled: true`, and app passwords may be created with `protocols: ["dav"]` (no mailbox list needed; `mailboxIds: []`). Addresses: server `https://<host>/dav/`, calendar collection `https://<host>/dav/calendars/<userId>/default/`, contacts collection `https://<host>/dav/addressbooks/<userId>/default/`, discovery `/.well-known/caldav` and `/.well-known/carddav` (PROPFIND; with curl/Basic `PROPFIND /dav/ Depth: 0` returned `207 application/xml` and `current-user-principal`). Authentication is Basic with a `dav` app password over HTTPS (plain HTTP only on loopback; `403` otherwise). While the switch is off, all these DAV paths and `GET /api/app-passwords` `dav.enabled` show off; the addresses answer `404`. Full setup and client instructions: [Calendar and contacts sync](caldav-carddav.md). `GET` on `/.well-known/caldav` with credentials answered `405`; use PROPFIND (or GET without credentials, which returns `301` to `/dav/`).

## 11. Contacts

Contacts are an **area**: an app plugin registers its own methods under an IETF capability and the JMAP server in the Email app hosts them (session, dispatch, result references, `createdIds`, memo, EventSource and blob download). The area is present when the Contacts app is built and switched on; the admin DAV switches do not gate it. An app that is off or not built has no contacts capability and the methods answer `unknownMethod`; an app switched off for an account (calendar only today) answers `accountNotSupportedByMethod`. The account capability is `{ "maxAddressBooksPerCard": 1, "mayCreateAddressBook": false }` (RFC 9610 §1.4.1): one address book per user (`id: "card-<userId>"`), created on demand.

Implemented standards: **RFC 9610** (JMAP Contacts), **RFC 9553** (JSContact 1.0), **RFC 9555** (JSContact ↔ vCard), on **RFC 8620** Core. `AddressBook/get|changes|set`, `ContactCard/get|changes|query|queryChanges|set|copy` are implemented; `ContactCard/queryChanges` answers `cannotCalculateChanges` (like mail queries) and `ContactCard/copy` only returns the standard single-account errors (`invalidArguments` for the same account, `fromAccountNotFound` otherwise).

The contacts capability appears in `capabilities`, `accounts[accountId].accountCapabilities` and `primaryAccounts` of the Session while the app is on. States are `j:contacts:<epoch>:<seq>` and are shared by `AddressBook` and `ContactCard`; both use the shared DAV change log (`dav_changes` / `dav_sync_state`), kept for 30 days. An address book or card change advances the token; the token from `/get` or `*/changes` is opaque. `AddressBook/changes` reports collection changes, `ContactCard/changes` object changes; both accept `maxChanges` (default 500, capped at 5000), coalesce created-then-destroyed away, and answer `cannotCalculateChanges` from another epoch, below the 30-day floor or ahead of the log. EventSource event types are `AddressBook` and `ContactCard`; they are part of the default `types` only when Contacts is visible and are never probed when not requested.

Records (shortened; recorded from the contacts area fixture, same objects as in an HTTP batch response):

`AddressBook/get`:

```json
{"accountId":"u1","state":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:1","list":[{"id":"card-u1","name":"Contacts","description":null,"sortOrder":0,"isDefault":true,"isSubscribed":true,"shareWith":null,"myRights":{"mayRead":true,"mayWrite":true,"mayShare":false,"mayDelete":false}}],"notFound":[]}
```

`ContactCard/set` create:

```json
{"accountId":"u1","oldState":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:1","newState":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:2","created":{"c":{"id":"card_RQXoiJAyHAgYoDG5TZqNb","uid":"ada-1","addressBookIds":{"card-u1":true},"created":"2026-12-31T12:51:55Z","updated":"2026-12-31T12:51:55Z","version":"1.0"}}}
```

`ContactCard/get`:

```json
{"accountId":"u1","state":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:2","list":[{"id":"card_RQXoiJAyHAgYoDG5TZqNb","@type":"Card","version":"1.0","uid":"ada-1","addressBookIds":{"card-u1":true},"created":"2026-12-31T12:51:55Z","updated":"2026-12-31T12:51:55Z","name":{"full":"Ada Lovelace","given":"Ada","surname":"Lovelace"},"organizations":{"o1":{"name":"Engine Works"}},"emails":{"e1":{"address":"ada@example.test","context":"work"}},"phones":{"p1":{"number":"+49 555 0100","features":{"mobile":true}}},"notes":{"n1":{"note":"First programmer"}}}],"notFound":[]}
```

### AddressBook

`AddressBook/get` takes `ids` (null/omitted returns the one default book; unknown ids go to `notFound`). The book object has `id`, `name`, `description`, `sortOrder`, `isDefault: true`, `isSubscribed: true`, `shareWith: null` and `myRights` (`mayRead`/`mayWrite` true, `mayShare`/`mayDelete` false). `AddressBook/set` can update `name` (≤ 255 UTF-8 octets), `description` and `sortOrder`; `create` and `destroy` are always refused (`forbidden`, or `addressBookHasContents` when the book still has cards), and `shareWith`, `isDefault`, `isSubscribed`, `myRights` are read-only (`invalidProperties`). `ifInState` is checked against the contacts token; a mismatch is `stateMismatch`. The updated row advances the token through `dav_collections` triggers.

### ContactCard

A card object is the stored `dav_cards` row: `id` = `dav_cards.id` (also the JMAP `id` and the CardDAV resource name without `.vcf`), `@type: "Card"`, `version: "1.0"`, `uid` (card UID, unique per user, immutable, generated when absent, ≤ 191 characters), `addressBookIds` (`{"card-<userId>": true}`), server-set `created`/`updated` (UTC seconds), and every RFC 9553 JSContact property:

- `name`, `nicknames`, `organizations`, `speakToAs`, `titles`, `emails`, `onlineServices`, `phones`, `preferredLanguages`, `calendars`, `schedulingAddresses`, `addresses`, `cryptoKeys`, `directories`, `links`, `media`, `localizations`, `anniversaries`, `keywords`, `notes`, `personalInfo`, `relatedTo`, `members`, `kind`, `language`, `prodId`, plus `vCardProps`, `vCardParams` and `vCardName`.
- `ContactCard/get` returns all properties unless `properties` asks for a subset (unknown name → `invalidArguments`); `ids: null` returns all cards when there are at most 200 and `requestTooLarge` above; explicit `ids` above 200 are `requestTooLarge`; duplicate ids are collapsed and unknown ones go to `notFound`.
- Every standard property is writable through `ContactCard/set`. Values without an exact native vCard form are stored in RFC 9555 §3.2.1 `JSPROP` (vCard 4.0) or `X-JSPROP` (vCard 3.0) and read back unchanged; native mappings cover Apple `X-SOCIALPROFILE`, grouped `itemN.URL`/`X-ABLabel`, `X-ABDATE`, `X-ADDRESSBOOKSERVER-KIND`, and inline `PHOTO` as media. The rest of a card's lines — unknown `X-*`, vendor lines, folded lines, groups and line endings — stay byte-for-byte unchanged when another property is updated.

`ContactCard/query` supports every RFC 9610 filter: `inAddressBook`, `uid`, `kind`, `hasMember`, `createdBefore`, `createdAfter`, `updatedBefore`, `updatedAfter`, `text`, `name`, `name/given`, `name/surname`, `name/surname2`, `nickname`, `organization`, `email`, `phone`, `onlineService`, `address`, `note`, and filter operators `{"operator":"AND"|"OR"|"NOT","conditions":[...]}`; string conditions match case-insensitive substrings (quoted phrases are single terms, whitespace splits terms). Sorts are `created`, `updated`, `name/given`, `name/surname`, `name/surname2` with collations `i;ascii-casemap` and `i;unicode-casemap`; paging uses `position`/`anchor`/`anchorOffset` and `limit` (capped at 500, echoed as `limit` when clamped); `calculateTotal` adds `total`. Unknown filters give `unsupportedFilter`, unknown sorts `unsupportedSort`, bad arguments `invalidArguments`, a missing anchor `anchorNotFound`. `queryState` is the contacts token and `canCalculateChanges` is always false; `ContactCard/queryChanges` answers `cannotCalculateChanges`.

`ContactCard/query`:

```json
{"accountId":"u1","queryState":"j:contacts:f47ef789-b6e1-40a5-b69f-46f8ec5e5484:2","canCalculateChanges":false,"position":0,"ids":["card_15FcJNiCXDKM916ST4pyp"],"total":1}
```

`ContactCard/set` follows RFC 8620 §5.3: `create` entries get a server id, `uid` when absent, `addressBookIds`, `created`/`updated` and `version` back and the id is put under `createdIds[creationId]`; `update` takes a patch object (JSON Pointer paths; nested objects merge, `null` deletes a field; replacing an array or changing a list element is `invalidPatch`; a missing parent is `invalidPatch`; server-set/immutable fields are `invalidProperties`; overlapping paths are `invalidPatch`) and returns `updated[id]: null` when only client properties changed; `destroy` removes the card. Unknown ids are `notFound`, `ifInState` mismatch is `stateMismatch`, a duplicate `uid` is `invalidProperties`, a card whose `kind` is not `group` cannot have `members`, and creation/destruction mirror into web contacts. A concurrent write that lands between read and write fails the stale guard and is reported as `invalidProperties` (“changed since read; refetch”) instead of overwriting. Limits: `maxObjectsInSet` 100 combined entries, 5000 cards per account, 20 MiB of card bodies and 1 MiB per card body (`tooLarge` when a single card is over 1 MiB, `overQuota` when the account limits would be exceeded).

`ContactCard/set` update:

```json
{"accountId":"u1","oldState":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:2","newState":"j:contacts:2a793394-28f0-42e8-89e0-0fcd35185a22:3","updated":{"card_RQXoiJAyHAgYoDG5TZqNb":null}}
```

### Photos and avatars

Photos are `media` entries (usually key `media1`, `kind: "photo"`). Upload bytes with `POST /jmap/upload/{accountId}` (JPEG, PNG, GIF or WebP, magic bytes checked, at most 1 MiB for a card photo) and reference the returned upload id in a card `media` entry as `blobId: "up~upl_<id>"`; `ContactCard/get` returns the stored media as `blobId: "cm~<cardId>~<seq>~<mediaKey>"` with `mediaType` and no `uri`. Fetch with `GET /jmap/download/{accountId}/cm~<cardId>~<seq>~<mediaKey>/<name>?type=image/png`; the blob id is valid only for the owning account, the current card sequence and that media key, so any card change invalidates old photo blob links. Inline `data:image/...` URIs are accepted and validated the same way and are stored as card bytes (output as `cm~` blobs); explicit remote `uri` values are stored — never fetched — and are not exposed as blobs. Bytes live in the vCard `PHOTO` (3.0 `PHOTO;ENCODING=b;TYPE=...` base64; the JMAP model presents inline bytes as `data:` URIs) inside the 1 MiB card body.

A web contact avatar (`contacts.avatar_key` in the bucket) and the card `PHOTO` are one picture: a web upload writes the card `PHOTO`, a CardDAV/JMAP `PHOTO` change updates the web avatar bucket, and removing either side removes the other. The newest change wins, the same bytes never write twice or add a second change-log entry, and only pictures the person uploaded are ever copied into cards (an existing avatar whose origin is unknown, for example from Gravatar or mail collection, is never copied; a stale avatar never overwrites a card photo or restores a removed one). Deleting a card keeps the contact's web avatar. Remote URLs are never fetched; Gravatar or other looked-up pictures are never written into cards. A web avatar upload that would exceed the card limit is refused with a clear message rather than breaking the card. Cards Mailflare writes itself (seeding, imports, web) are plain vCard 3.0: `FN`, `N`, `EMAIL`, `TEL`, `ADR` with real components (the formatted address goes into the street component), `ORG`, `TITLE`, `BDAY`, `NOTE` and `PHOTO;ENCODING=b;TYPE=JPEG`/`PNG`, with no `X-JSPROP` and no `JS*` parameters; on JMAP writes `X-JSPROP`/`JSPROP` is used only for data without a native vCard form, a native line wins over a stale JSPROP, and the next write removes the stale line.

### Imported contacts and seeding

Manual contacts and imported contacts (`source: "import"`, with `contact_details`) both become cards; `contact_details` is used whatever the contact source became later. Importing contacts creates cards at once; phones, addresses, organisation, title, birthday and note from `contact_details` are written into the vCard, and several addresses of one imported person make one card. Re-importing adds new details to an existing linked card without removing or overwriting lines the person changed. The address book seeds existing pre-cursor contacts when it is first read and catches up unblocked imported contacts (also on books whose seeding already finished), resumable and idempotent; a contact already on a card gets no second card. Once a card was deleted on a phone or over JMAP, or an address was removed from a card, that contact is marked in `contact_card_state` and seeding, cron and automatic import sync never recreate it; editing or saving it in the web app or importing it again by hand clears the mark. After a book's first seeding run cron only looks for unblocked pending imports (one cheap query for all users together), and no periodic work remains once they are carded. Contacts only collected from mail (inbound/outbound) stay web-only until edited by hand; own addresses are never seeded.

### Permissions and limits

Contacts belong to the user account, like mail: shared-mailbox delegates never see the owner's contacts over JMAP or CardDAV, and mailbox-scoped app passwords still see the key owner's whole address book when the key has the `jmap` scope (contacts are not mailbox-scoped). Server limits: 200 objects per get (`requestTooLarge`), 500 query limit, 5000 cards, 20 MiB of card bodies, 1 MiB per card, 191-character `uid`, 20 emails per card, 255 UTF-8 octets address book name, 32 calls per request (core). Writes on an old database before the new `dav_collections` triggers or even without the newer tables degrade safely: reads answer defaults/empty cards, `*/changes` answers `cannotCalculateChanges` instead of a server error.

## 12. Calendars

Calendars are a JMAP **area** like Contacts: the Calendar app registers its adapter and the Email app hosts session, dispatch, result references, `createdIds`, the per-request memo, EventSource and blob reads. The area is present only while the Calendar app is built and switched on, the account has `calendarEnabled: true`, and the calendar JMAP migrations are applied (the `uid` family of columns on `calendar_events`, the notification and iTIP outbox tables, and the change triggers). Until the migrations are applied the capability is hidden and its methods answer `accountNotSupportedByMethod`; an app that is off or not built answers `unknownMethod`. The `jmap` scope opens calendars for app passwords, device keys and API keys; shared-mailbox delegates never get another user's calendar over JMAP. Calendar events remain the same rows CalDAV, the web calendar, feeds, reminders and booking use.

Implemented standards: **draft-ietf-jmap-calendars-36** (1 December 2026), **JSCalendar 2.0** (draft-ietf-calext-jscalendarbis-25), **JSCalendar ↔ iCalendar** (draft-ietf-calext-jscalendar-icalendar-33), with iCalendar RFC 5545, iTIP RFC 5546, iMIP RFC 6047 and JMAP Core RFC 8620.

### Capabilities and session

While visible, the Session advertises `urn:ietf:params:jmap:calendars` in `capabilities`, `accounts[accountId].accountCapabilities` and `primaryAccounts`, and `urn:ietf:params:jmap:calendars:parse` as `{}` in `capabilities` and `accountCapabilities`. The calendar account capability is `{ "maxCalendarsPerEvent": 1, "minDateTime": "1900-01-01T00:00:00Z", "maxDateTime": "2200-01-01T00:00:00Z", "maxExpandedQueryDuration": "PT0S", "maxParticipantsPerEvent": 100, "mayCreateCalendar": true }`; `mayCreateCalendar` is `true` when multiple calendars are enabled for the account and the key is not limited to mailboxes, otherwise `false`. `urn:ietf:params:jmap:principals:availability` is not advertised and `Principal/getAvailability` is `unknownMethod`: there is no sharing or principals lookup, and clients use `CalendarEvent/query` over the visible window. A hidden area (app off, account switch off, or pre-migration database) is absent from the Session; its methods answer `unknownMethod` when the app is off/not built and `accountNotSupportedByMethod` when only the account or the schema hides it. Session `state` stays a hash of the Session metadata only; calendar writes never move it.

EventSource event types are `Calendar`, `CalendarEvent`, `ParticipantIdentity` and `CalendarEventNotification`, included only when the area is visible and requested. `CalendarAlert` is not an event type in this version: clients read and set `alerts` on events and schedule notifications locally. Only areas with a requested event type are probed; an explicit mail-only `types` list does no calendar query. States for `Calendar`, `CalendarEvent` and `CalendarEventNotification` are the shared token `j:calendars:<epoch>:<seq>` over the DAV change log (`dav_changes` / `dav_sync_state`, 30-day retention); `ParticipantIdentity` uses `pid:<sha256 of sorted identities>`. Stale tokens, foreign epochs and states below the retention floor answer `cannotCalculateChanges`.

### Calendar

Every account has one base calendar, id `cal-<userId>` (the `dav_collections` row `cal:<userId>`; without the row the defaults apply), plus up to 49 further calendars with ids `cal-<slug>` (stored as `cal:<userId>:<slug>`, slug `[A-Za-z0-9_-]{1,64}`). The base calendar cannot be destroyed; exactly one calendar is the default (the base calendar when no options row says otherwise). Properties: `id`, `name` (default `"Mailflare"`, 1–255 UTF-8 octets), `description` (nullable), `color` (stored as `#rrggbbaa`; input CSS name, `#rgb`, `#rrggbb`; exposed as `#rrggbb` or the CSS name), `sortOrder` (0 ≤ n < 2^31), `isVisible` (boolean, default `true`), `includeInAvailability` (`"all"` or `"none"`, default `"all"`; `"attending"` is refused with `invalidProperties`), `timeZone` (always the account time zone in `users.time_zone`; setting it re-anchors floating and all-day events, recurring ones included, to the new zone so their wall time or date stays, freezes legacy series and updates the user like the time-zone setting, moving `Calendar/changes` for every moved event), and read-only `isSubscribed: true`, `isDefault`, `defaultAlertsWithTime: null`, `defaultAlertsWithoutTime: null`, `shareWith: null`, `myRights: { mayReadFreeBusy, mayReadItems, mayWriteAll, mayWriteOwn, mayUpdatePrivate, mayRSVP: true, mayShare: false, mayDelete }`. `mayDelete` is `false` for the base calendar, the default calendar and any key limited to mailboxes, and `true` for another calendar of a full key. Unknown properties are `invalidProperties`; `shareWith` writes are `forbidden`; default-alert writes and `isDefault` writes are `invalidProperties`.

`Calendar/get` returns every calendar in display order for `ids: null`/omitted (unknown ids go to `notFound`, `properties` filters known property names). `Calendar/changes` reports every calendar's collection row as its JMAP id (`cal-<userId>` and `cal-<slug>`); address-book and `ntf_…`/`dav~` rows are skipped. `Calendar/set` creates (`create` with creation ids; a new calendar has `isDefault: false`, `name` required, a server-generated slug from the name, at most 50 calendars per account, over the limit `overQuota`; many creates in one call are inserted in chunked statements under shared guards, so one batch stays well inside the database statement and bound-parameter limits), updates metadata/options and destroys. An update may also key a calendar created in the same call by its `#creationId`; the final state appears in `created` and `updated[id]` is `null`. `destroy` on the base or default calendar is `forbidden`; without `onDestroyRemoveEvents: true` a calendar with events answers `calendarHasEvent`; with `true` all event rows of that calendar are deleted by calendar membership in one statement and the calendar row last, all in one atomic batch, and the deleted events are logged and their meeting links closed after commit. Calendars destroyed in one call share a bound of 5000 event rows: above it the affected calendar is refused before anything is deleted with `notDestroyed[id].type: "tooLarge"` (not a quota error) and keeps its events and row, and a calendar is never reported destroyed while it still exists. `onSuccessSetIsDefault` switches only when nothing in the call failed (`notCreated`, `notUpdated` and `notDestroyed` all empty); it names a calendar that exists after the call (including a creation reference such as `"#c"`), reporting `isDefault` changes for the target and previous default. An unknown or forbidden target (including a target being destroyed, or any target on a mailbox-limited key) is ignored silently and the rest of the call stands. Creating further calendars, updating further calendars, destroying calendars and choosing the default need a key not limited to mailboxes (`forbidden` per object for create/update/destroy; a mailbox-limited key's `onSuccessSetIsDefault` is simply ignored). A mailbox-limited key may list calendars and may still update the base calendar's metadata (name, description, colour, sortOrder, timeZone) as before. `ifInState` is checked against the shared state and guarded inside the write batch (`stateMismatch` on a mismatch); `create` accepts creation references in later calls of the same request, and per-object failures stay in `notCreated`/`notUpdated`/`notDestroyed` while siblings apply. A no-op update does not move the state. Before the multiple-calendar migration, `Calendar/set` remains update-only on the base calendar (`create`/`destroy` answer `singleton`, options are fixed to visible/`all`).

### CalendarEvent

One `CalendarEvent` is one master row of `calendar_events`; its `id` is the row id and the same id CalDAV serves under `<id>.ics`. DAV override rows (`dav_object_id = master.id`) and `calendar_event_overrides` rows are folded into the master's `recurrenceOverrides`, never listed or matched as separate events; `CalendarEventNotification` rows (`ntf_…`) are not events. `needs-action` and `declined` (and cancelled) events stay visible over JMAP with their `participants` participation status, while CalDAV, the feed and booking keep hiding them as before. `uid` is `calendar_events.uid` (falls back to the stored DAV object uid and then `<id>@mailflare` on old rows); CalDAV, the feed, invitations and JMAP share it. `calendarIds` always has exactly one id: `{ "cal-<userId>": true }` for the base calendar or `{ "cal-<slug>": true }` for a further calendar; creating with zero, two or an unknown/foreign calendar id is `invalidProperties` for `calendarIds`, and the field is returned in `get`, `set` responses, query/change streams and notification snapshots. `color` is omitted while the event uses its calendar's colour (`use_calendar_color`); setting `color` pins an own colour and setting it to `null` returns to the calendar colour. `virtualLocations` is read-only and derived from stored `CONFERENCE` / `X-GOOGLE-CONFERENCE` (and similar conference) lines in normal `CalendarEvent/get`; raw lines stay in the body. Unknown JSCalendar properties round-trip through the event's stored body/extra JSON; `iCalendar` is returned only when explicitly requested, and `method` is refused on stored events.

`CalendarEvent/get` accepts `ids` (null returns all master rows up to 200; more is `requestTooLarge`), `properties` (unknown name is `invalidArguments`, `id` is always included), `timeZone` for floating times and override-key comparisons (default `Etc/UTC`), `recurrenceOverridesBefore`/`recurrenceOverridesAfter` (UTCDateTime filters over override keys; `After` includes an override on the exact instant), `reduceParticipants` (accepted, no-op), and `utcStart`/`utcEnd` (computed only when explicitly requested; asking for either together with `recurrenceOverrides` is `invalidArguments`). Missing ids go to `notFound`.

`CalendarEvent/changes` follows RFC 8620 §5.2 over stored event ids only, skipping collection rows, `ntf_…` notifications and `dav~…` move tombstones (paging past them in SQL until `maxChanges` events or the end), coalescing created-then-destroyed away; `maxChanges` is 500 by default and capped at 5000. `CalendarEvent/query` supports filter conditions `inCalendar` (the JMAP calendar id `cal-<userId>` or `cal-<slug>`; the event's effective calendar, unknown ids match nothing), `after` and `before` (LocalDateTime in the query `timeZone`; matches when an occurrence ends after `after` or starts before `before`, using the bounded recurrence expander over the stored rule, exclusions and moved overrides; budget exhaustion or an unsupported custom rule answers `cannotCalculateOccurrences`), `text`, `title`, `description`, `location`, `owner` (an `isOwner` participant or the organizer), `participant` and `uid`, with `AND`/`OR`/`NOT` operators (`NOT` matches when none of its conditions match); unknown filter fields are `unsupportedFilter` and unknown sorts `unsupportedSort`. Sorts are `id`, `uid`, `start` (default), `created` and `updated`, with `position`, `anchor`, `anchorOffset`, `limit` and `calculateTotal`. `expandRecurrences: true` is refused with `invalidArguments` (no synthetic ids); `CalendarEvent/queryChanges` always answers `cannotCalculateChanges`. `CalendarEvent/copy` only returns the standard single-account errors (`invalidArguments` for the same account, `accountNotFound` otherwise). `CalendarEvent/parse` accepts uploaded blobs (`up~upl_…`), parses up to 1 MiB and 40 VEVENTs with the same converter and caps as CalDAV, never stores anything, and returns `parsed` (metadata `id`, `baseEventId`, `calendarIds`, `isDraft`, `isOrigin` are `null`, `method` is the lower-case top-level METHOD, `iCalendar` carries the unknown raw parts), `notFound` and `notParsable`.

`CalendarEvent/set` defaults `sendSchedulingMessages` to `false` and stores nothing else when `ifInState` is stale (`stateMismatch`, no outbox row, no mail). It validates every object against the pre-call snapshot and reports per-object errors in `notCreated`/`notUpdated`/`notDestroyed`; siblings still apply. Creates generate the id and, when absent, a UUID `uid`, set `@type`, `version`, `calendarIds` (required, exactly one calendar id — the base calendar, a further calendar of the account, or a `#creationId` reference to a calendar created in the same request), `created`/`updated` and `sequence: 0`, auto-set `organizerCalendarAddress` to the account identity when participants exist, refuse `method`/`virtualLocations`/`iCalendar`/`inviteStatus` (server-set), and answer `alreadyExists` with `existingId` for a duplicate uid. `created` returns every property the server set, including the automatic `organizerCalendarAddress`. Updates use RFC 8620 patch objects (JSON Pointer paths, nested objects merge, `null` clears optional values, overlapping paths are `invalidPatch`, and every path's parent must already exist: adding a `recurrenceOverrides` entry patches the whole `recurrenceOverrides` map or, once it exists, the whole `recurrenceOverrides/<time>` object; a sub-path of an override that is not there yet is `invalidPatch`, as in RFC 8620 §5.3 and draft -36 §5.9.1). An update may also key an object created in the same call by its `#creationId`; the update is applied in the same batch and `updated[id]` is `null` when only client properties changed. Changing `calendarIds` moves the event (and its override rows) to exactly one calendar of the account; moving an origin or a received invitation sends no mail and never raises `sequence`. Both the whole-object form and patch paths (`calendarIds/<id>: true` together with `calendarIds/<old>: null`, creation references such as `#work` included) are accepted: every `calendarIds` path applies to the current map and exactly one `true` entry must remain, so a lone `calendarIds/<new>: true` that leaves two entries is `invalidProperties`. An update without `calendarIds` never writes the event's calendar, so a concurrent move stands. `updated` returns every property the server set or changed (for example `updated`, a raised `sequence`, or translated `start`/`duration`/`timeZone`) and is `null` only for a no-op. `utcStart`/`utcEnd` writes translate to `start`/`duration`/`timeZone` and cannot accompany `start`, `duration` or `timeZone` (`invalidProperties`). Origin updates bump `sequence` by 1 on a content change unless an explicit greater value is sent (explicit values ≤ current become current + 1), and accept a greater explicit sequence; per-user changes (alerts, `useDefaultAlerts`, color, freeBusyStatus, keywords) and moving calendars do not bump it. Received (non-origin) events allow only per-user properties, moving calendars and the user's own participant RSVP fields (including per-occurrence `recurrenceOverrides/.../participants/<own>/…`); anything else is `forbidden`, and moving or changing keywords of a received invitation keeps the stored iCalendar `SEQUENCE` at the invitation's `inviteSequence` instead of raising it. A participant present only in an occurrence override keeps `@type` and `calendarAddress` and gets a participant id that collides with no master participant of another address; the delivered override carries the complete effective participant map, including when only a stored occurrence response exists (all master participants plus the answered status). A guest answers an occurrence either with the pointer form `recurrenceOverrides/<time>/participants/<id>/participationStatus` or with the whole participant object under `recurrenceOverrides/<time>/participants/<id>` (or the complete `participants` map) where only the RSVP fields are changed; a direct pointer to `participants/<id>/calendarAddress` is ignored and an existing address never changes. Setting `recurrenceOverrides` to `null` or removing an occurrence override drops that occurrence's response rows; response rows stay only for guests still listed in the event's participants. No-op updates do not move `updated`, sequence, state or mail. Destroy removes the master and its DAV override rows and logs destroyed. Limits: per-object `tooLarge` above 1 MiB and `overQuota` above 50 MiB of stored calendar bodies; more than 200 objects in one method call is `requestTooLarge`.

`inviteStatus` is server-set vendor data behind the capability `https://hyprflare.app/jmap/calendars`: `CalendarEvent/get` returns it only when the request's `using` includes that capability, and otherwise the property is absent even if requested. Its keys are participant ids (for example `p2`), never e-mail addresses, and each value carries `state` (`pending`/`sent`/`refused`/`unknown`/`expired`), optional `reason` (for example `"gone"` for a refused iCloud answer), `revision` and `updatedAt`. `CalendarEvent/set` create and update refuse client writes to `inviteStatus` (`invalidProperties`, `properties: ["inviteStatus"]`), and an ordinary update keeps the stored server-set value.

### Scheduling messages and iCloud invitations

Scheduling mail is sent only when `CalendarEvent/set` requests `sendSchedulingMessages: true`; with `false` or absent, Hyprflare sends no REQUEST, CANCEL or REPLY, writes no outbox row and never answers an iCloud invitation. With `true`, the server plans the iTIP messages for all accepted changes before writing: creates and content/sequence updates send `REQUEST` to non-owner participants (excluding the owner's own addresses and the organizer), removed participants and exclusions get `CANCEL`, destroying an origin event sends `CANCEL` with an incremented sequence, draft flips from draft to confirmed send `REQUEST`, and a received invitation replies with `REPLY` to the stored `ORGANIZER` for the user's own participation changes (or `PARTSTAT=DECLINED` when destroying an answered invitation). An answer to an occurrence uses the attendee address and mailbox of that override's own participant and the override's title/start in the reply; moving calendars never sends mail. Each message is keyed in the outbox by event, uid, method, recipient, occurrence and sequence, so retries and parallel calls never send twice; delivery failures are logged and leave the event change standing. Splitting a series in one set call (shorten the old event and create the new one) sends one `REQUEST` for each half, never a `CANCEL` for the shortened old half, and only for the half that succeeded when the other half failed.

**iCloud rule:** when the stored organizer is an iCloud relay address at `imip.me.com` (Apple's organizer token), the server answers iCloud itself through Apple's web endpoint and reads the answer back after delivery—for JMAP `REPLY` answers with `sendSchedulingMessages: true` as well as for the web answer routes. It does not send a `REPLY` mail to `imip.me.com`; the relay token is a secret and never appears in logs, error messages or client-readable outbox rows (outbox rows mask the relay address). Because the token comes from the original invitation message, a received event without its invitation message stays unconfirmed and is reported as such; Hyprflare never falls back to a plain mail to the relay. With `https://hyprflare.app/jmap/calendars` in `using`, a `CalendarEvent/set` with `sendSchedulingMessages: true` reports an iCloud answer that could not be confirmed in a top-level `unconfirmed` array (`[{ "recipient": "[masked]@imip.me.com", "reason": "gone" }]`); without the capability the field is omitted. The same reason is exposed in `inviteStatus` under the organizer participant id.

### ParticipantIdentity, notifications and alerts

`ParticipantIdentity` has one object per own address: the account e-mail (default, `isDefault: true`), active mailbox addresses and enabled aliases, with deterministic id `pid_<sha256(mailto address)[0..16]>`, `calendarAddress: "mailto:…"` (lower-case), `name` from the user/mailbox/alias display name, and at most one default. `get`/`changes` are supported (`changes` answers `cannotCalculateChanges` whenever the identity state moved, since the list has no per-object log); `set` is refused per object with `forbidden` and `onSuccessSetIsDefault` is ignored without error (identities are managed out of band).

`CalendarEventNotification` objects expose `id`, `created`, `changedBy` (`name`/`email`/`calendarAddress` of the external actor, or `null`), `comment`, `type` (`created`/`updated`/`destroyed`), `calendarEventId`, `isDraft`, `event` (the before/after owner view snapshot when stored) and `eventPatch` (the patch for updates). They are created only for changes the user did not make (inbound iTIP add/update/cancel and guest replies), capped at 200 per user and pruned after 30 days; their triggers log `ntf_…` keys in the calendar change stream. `get` (up to 200), `changes` (only `ntf_…` keys), `query` (filters `after`, `before` on `created`, `type`, `calendarEventIds`, `AND`/`OR`/`NOT`; sort `created`, default newest first; standard paging) and `set` destroy-only (`create`/`update` are `forbidden`) are implemented; `queryChanges` is `cannotCalculateChanges`.

Alerts live on the event's `alerts` map. Acknowledging (`alerts/<id>/acknowledged`) or snoozing (adding an `AbsoluteTrigger` alert with `relatedTo` pointing at the original alert) is an ordinary `CalendarEvent/set` patch and never creates or changes `recurrenceOverrides`; patching any other field leaves the stored `alerts` JSON (including acknowledged and snoozed entries) untouched, and only an `alerts`/`useDefaultAlerts` change resets the reminder marker. `CalendarAlert` push is not offered in this version.

### Examples

The JSON blocks below are literal `CalendarEvent/set` arguments (`accountId: "u1"` is the session account). Responses show the server-set or server-changed fields.

Create with guests (`sendSchedulingMessages: true` sends one `REQUEST` to the guest and auto-sets the organizer to the account address):
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","sendSchedulingMessages":true,"create":{"c":{"calendarIds":{"cal-u1":true},"uid":"review@example.test","title":"Design review","start":"2027-05-04T10:00:00","duration":"PT1H","timeZone":"Europe/Berlin","participants":{"p1":{"@type":"Participant","calendarAddress":"mailto:guest@example.test","role":"required","participationStatus":"needs-action"}}}}}}
```
`created.c` contains `id`, `uid: "review@example.test"`, `sequence: 0`, `organizerCalendarAddress: "mailto:owner@example.test"`, `isOrigin: true`, `isDraft: false`, `created` and `updated`.

Answer a received invitation (event `evt_invite`, own participant `p1`): `sendSchedulingMessages: true` sends one `REPLY` to the stored organizer and leaves the sequence unchanged:
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","sendSchedulingMessages":true,"update":{"evt_invite":{"participants/p1/participationStatus":"accepted"}}}}
```
`updated.evt_invite` is `{ "updated": "<server time>" }`.

Move one occurrence of a series that already has `recurrenceOverrides` (event `evt_standup`):
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","update":{"evt_standup":{"recurrenceOverrides/2027-05-05T09:00:00":{"title":"Standup (moved)","start":"2027-05-05T11:00:00"}}}}}
```
`updated.evt_standup` contains the raised `sequence` and `updated`. If the event has no `recurrenceOverrides` yet, patch the whole map instead of a sub-path:
```json
{"recurrenceOverrides":{"2027-05-05T09:00:00":{"title":"Standup (moved)","start":"2027-05-05T11:00:00"}}}
```
Patching `recurrenceOverrides/2027-05-06T09:00:00/title` while that override does not exist yet is `invalidPatch`; add the whole `recurrenceOverrides/<time>` object first.

Split a series in one call (event `evt_split`: shorten the old half and create the new half with a new `uid`; one `REQUEST` goes out per half, no `CANCEL`):
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","sendSchedulingMessages":true,"update":{"evt_split":{"title":"Old half","recurrenceRule":{"frequency":"daily","count":5}}},"create":{"fork":{"calendarIds":{"cal-u1":true},"uid":"split-new@example.test","title":"New half","start":"2027-07-06T10:00:00","duration":"PT1H","timeZone":"Europe/Berlin","participants":{"p1":{"@type":"Participant","calendarAddress":"mailto:guest@example.test","role":"required","participationStatus":"needs-action"}}}}}}
```
`updated.evt_split` has `sequence: 1` and `updated`; `created.fork` has `sequence: 0`, `organizerCalendarAddress: "mailto:owner@example.test"` and an `id`; the old and new UIDs each get one `REQUEST`.

### Limits, old databases and CalDAV

Limits: 200 objects per `get` (`requestTooLarge`), 100 per `set` through the JMAP host (the area refuses above 200 for direct calls), 50 calendars per account (create above the limit is `overQuota`), 5000 `maxChanges` (default 500), 1 MiB per event body (`tooLarge`), 50 MiB calendar bodies per account (`overQuota`), 100 participants per event, event dates inside 1900–2200, and at most 5000 event rows removed by one `Calendar/set` destroy call over all calendars in it (above it the affected calendar is `tooLarge` and keeps all its events). Before the calendar migrations are applied, the capability is hidden and every calendar method answers `accountNotSupportedByMethod`; reads call the shared UID backfill so legacy rows adopt their stored uid, while unrecoverable rows keep their legacy `<id>@mailflare` uid. With the calendar JMAP migrations but before the multiple-calendar migration the account has only the base calendar and `Calendar/set` behaves as before (update-only, `create`/`destroy` answer `singleton`); after both the core collection triggers and the plugin 0005 migration multiple calendars work as documented here. CalDAV continues to work on the same rows: a JMAP create/update is visible in CalDAV at `<id>.ics` with the same `uid`, and a CalDAV PUT/DELETE appears in `CalendarEvent/get`/`query`/`changes` and moves the same state token; an override keeps its own iCalendar `ATTENDEE` list when a JMAP edit rewrites the body.

### Multiple calendars: client examples

Create a calendar, make it the default in the same call with a creation reference, and create an event in it in a later call of one request:
```json
{"name":"Calendar/set","args":{"accountId":"u1","create":{"work":{"name":"Work","color":"#ff0000","description":"Team","sortOrder":1,"isVisible":true,"includeInAvailability":"all"}},"onSuccessSetIsDefault":"#work"}}
```
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","create":{"e":{"calendarIds":{"cal-work":true},"uid":"work-event@example.test","title":"Planning","start":"2027-05-04T10:00:00","duration":"PT1H","timeZone":"Europe/Berlin"}}}}
```
The same shape accepts `"#work"` as the key of `calendarIds` when the Calendar/set call is earlier in the same request. Move an event between calendars (no mail, `sequence` unchanged):
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","update":{"evt_1":{"calendarIds":{"cal-u1":true}}}}}
```
The patch-path form applies every `calendarIds` path to the current map first, so moving out of `cal-work` into the base calendar is:
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","update":{"evt_1":{"calendarIds/cal-u1":true,"calendarIds/cal-work":null}}}}
```
Filter by calendar:
```json
{"name":"CalendarEvent/query","args":{"accountId":"u1","filter":{"inCalendar":"cal-work"}}}
```
Destroy a calendar and its events (the base and default calendars refuse with `forbidden`; without `onDestroyRemoveEvents: true` a calendar with events answers `calendarHasEvent`; with `true` all its events and the calendar row are deleted atomically in one batch; if the calendars in one call hold more than 5000 event rows together, the affected calendar keeps all its events and is reported in `notDestroyed` as `tooLarge`, not a quota error). The server marks the events' meeting links cancelled but does not close video provider rooms (the same as single-event destroy):
```json
{"name":"Calendar/set","args":{"accountId":"u1","destroy":["cal-work"],"onDestroyRemoveEvents":true}}
```
Answer an occurrence for which only the override lists the guest (use the participant id and complete participant map delivered in `recurrenceOverrides/<time>.participants`):
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","sendSchedulingMessages":true,"update":{"evt_series":{"recurrenceOverrides/2027-05-11T10:00:00/participants/p3/participationStatus":"accepted"}}}}
```
The whole object form is equivalent:
```json
{"name":"CalendarEvent/set","args":{"accountId":"u1","sendSchedulingMessages":true,"update":{"evt_series":{"recurrenceOverrides/2027-05-11T10:00:00/participants/p3":{"@type":"Participant","calendarAddress":"mailto:owner@example.test","participationStatus":"accepted"}}}}}
```

## 13. Differences from Fastmail and Stalwart

Fastmail and Stalwart columns describe their public/documented JMAP behaviour; they were not tested here. The last column is what a provider profile for Hyprpost must set when the session shows Hyprflare (the capability set and mailbox tree in sections 1 and 3 are the reliable detection).

| Area | Hyprflare | Fastmail | Stalwart | What the Hyprflare provider profile must do |
| --- | --- | --- | --- | --- |
| Account / mailbox tree | One account per user; every address and shared mailbox is a root Mailbox (`role:null`, `parentId:null`) whose children are the six system folders and user folders; `mayCreateTopLevelMailbox:false`; root cannot hold mail | System folders and folders are top-level Mailboxes under the account; no synthetic root per address | Account mailboxes are top-level; system roles at top level | Build a tree from `parentId`; use roots as address headings, not folders; create folders under root/folder ids; never assume system folders have `parentId:null` |
| Labels | Keywords on messages + custom `https://hyprflare.app/jmap/labels` (`Label/get|query|changes|set`; deprecated alias `https://streil.me/jmap/labels`); Label objects carry `mailboxId`, `Label/get` honours `properties`, `Label/query` filters by `mailboxId`/`name` and pages large sets; labels are not Mailboxes; exactly one Mailbox per message (`maxMailboxesPerEmail:1`) | Labels/folders are Mailboxes; a message can be in several Mailboxes (multiple `mailboxIds`) | Mailboxes with multiple membership supported by JMAP Mail; no Hyprflare label capability | Flag profile as `labelsAreKeywords` + custom capability; never create Mailbox objects for labels; never send two `mailboxIds`; use `Label/*` only when the capability is advertised and listed in `using` |
| System folders | Fixed English names, use `role`; sortOrders 1..6; own folders use 7 + stored order and follow the web app order | Localised/standard names; roles top-level | Standard roles top-level | Identify system folders by `role`, not name; render role order or the returned numbers |
| Folder/I label limits | 250 folders, depth 10 below root, 80-char names; 500 labels; 100 keywords/message; 255-char keyword | Different limits; labels are Mailboxes | Different server limits | Read session limits and handle `overQuota`/`invalidProperties`; enforce client caps |
| `Email/queryChanges` | `cannotCalculateChanges`; always full requery | Implemented | Implemented | Disable incremental query state; requery and replace ids on any state change |
| Changes methods | `Email/Mailbox/Thread/Label/changes`; area `AddressBook/ContactCard/changes` and calendar `*/changes` when visible; `Identity/changes` and `EmailSubmission/changes` unsupported; `*/queryChanges` unsupported | More change feeds, including submissions/identities | Supports changes for mail objects | Only call supported change methods; refetch identities/submissions instead of changes; resync after `cannotCalculateChanges` |
| Push | EventSource only with the same `Authorization` header as `apiUrl`, 2 s poll, 500-query budget closes stream, `types` default is standard mail types plus visible area event types (omits `Label`), unknown-only `types` sends pings and flushes headers at once, `closeafter=state`, `ping` 30 default/10 min/0 off | EventSource and WebSocket push (RFC 8887); may support PushSubscription | WebSocket push and possibly WebPush/PushSubscription | Use SSE transport when no WebSocket capability; add `Label` to `types` and area types you use; header auth via `fetch`; never put tokens in URLs; reconnect on EOF; no PushSubscription |
| Submission | `maxDelayedSend:0`; future `sendAt`, envelope hold parameters and `hold` refused; `onSuccessUpdateEmail`/`onSuccessDestroyEmail` honoured via an implicit `Email/set`; moving draft to Sent leaves one message with the draft id; no duplicate sent copy; `EmailSubmission/get/query` answered from outbound jobs; Bcc kept in sent copy | RFC semantics for onSuccess*, delayed send/undo, submission query/get | RFC submission features; delayed/scheduled handling per server | Force immediate send; do not offer scheduling; send `onSuccessUpdateEmail`/`onSuccessDestroyEmail` and follow the implicit `Email/set` response; remember the draft id survives on move-to-Sent and the sent id survives on destroy; `EmailSubmission/get/query` can be used for history |
| Identity | Read-only generated per sendable address; `Identity/get` only, `state:"identities"`, `Identity/set` forbidden, no signatures | Mutable identities with signatures, reply-to, bcc | Mutable identities/signatures | Read-only identity picker; do not edit/sync signatures over JMAP; use mailbox identity email/id |
| Capabilities absent | No vacationresponse, sieve, quota, websocket, push; contacts capability appears only when the Contacts app is on and visible, calendars when provided and enabled for the account; CardDAV/CalDAV remain available when DAV is switched on | Vacation/Sieve/Contacts/Calendars/WebSocket | Sieve/Vacation/WebSocket/etc. depending on build | Capability-gate features from the Session; hide features and call home only for advertised capabilities/methods; never call missing methods |
| Import/copy/parse | `Email/import` only; one upload can feed several imports; drafts claim uploads; no copy/parse | `Email/import`, `Email/copy`, `Email/parse` | `Email/import`, copy/parse commonly available | Disable copy/parse; uploads can be reused for imports; a draft using an upload removes it; handle Drafts/full-access rules |
| Auth | App password Basic/Bearer; no OAuth; same header auth for API and EventSource; no tokens in addresses/query strings | OAuth/API tokens typical | OAuth/OIDC and app passwords possible | App-password setup flow, header auth everywhere; no OAuth redirect; never put tokens in URLs |
| System keywords | Stored/derived: `$seen,$flagged,$draft,$promotion,$answered,$forwarded` (answered/forwarded stored in a message flags table, also set by the server on a sent reply or forward); `$junk/$notjunk` accepted as spam-training triggers (move + feedback), not stored | `$answered/$forwarded` stored; standard keywords | Standard keywords | Read and set `$answered/$forwarded` like other system flags; treat other unknown `$` keywords as absent; use `$junk/$notjunk` to train spam; `$promotion` only with Promotions enabled |
| Search | Limited sorts/filters (section 8); no arbitrary headers; queryChanges unsupported; size includes UTF-8 bodies and attachments (SQL subquery); unknown fields `unsupportedFilter`, bad operators `invalidArguments` | Broader search/sorts | Broader search/sorts | Use only advertised sorts and section 8 filters; handle `unsupportedFilter`; size queries cost a per-candidate attachment subquery |
| Shared mailboxes | All shared mailboxes appear as roots under the same account; read_only/send_as/send_on_behalf/full_access; drafts private to author; moves/folders need full_access | Sharing/accounts model differs | Sharing differs | Show shared roots with rights; hide write actions per `myRights`; private drafts are only visible to their author; moving mail needs full_access |

## 14. Checklist for the provider

Ten things to do:

1. **Discover and store the Session.** GET `/.well-known/jmap` (follow the 301 only when unauthenticated or POST directly with credentials); keep `apiUrl`, `uploadUrl`, `downloadUrl`, `eventSourceUrl`, `accountId`, and the capability set. Session `state` is a metadata hash, not a data state; keep data states from `/get` answers and `*/changes`. Read `accounts[accountId].accountCapabilities["https://hyprflare.app/jmap/server"].authservId` if present to know when the topmost `mx.cloudflare.net` `Authentication-Results` header on newly received mail (not imported mail) is trustworthy. Detect Hyprflare by `https://hyprflare.app/jmap/server` (`name: "Hyprflare"`, `version` = Email app version) and `https://hyprflare.app/jmap/labels` (or the deprecated `https://streil.me/jmap/labels`) plus mail/submission and no vacation/sieve/quota/websocket/push; never hardcode host or paths.
2. **Authenticate with an app password.** Let the user create/paste one with JMAP protocol and mailboxes; send `Authorization: Bearer` (or Basic with any username). Handle `401`, `403` scope, and `429` with `Retry-After`; the account password never works. Keep the key out of logs.
3. **Build the mailbox tree.** Read `Mailbox/get` (and `Mailbox/changes`); treat each `parentId:null` root as an address/shared-mailbox group; show its six system folders by `role` and folders by `sortOrder`. Do not offer the root as a folder or move target. Handle multiple roots and read-only shared roots.
4. **Respect rights.** Drive actions from `myRights` and permission level: read_only can read; send_as/send_on_behalf can set seen/flags and add existing labels and submit; full_access can move mail, create/rename/delete folders, import into non-Drafts and manage labels. Never send a move/delete for read-only or a new label keyword without full_access.
5. **Model labels as keywords.** Render names, colours and `mailboxId` from `Label/get` when `https://hyprflare.app/jmap/labels` (or the deprecated `https://streil.me/jmap/labels`) is in `using` (add it to `using` for `Label/*`); fall back to raw keywords otherwise. Treat non-`$` keywords as labels and `$` keywords as system flags; `$answered`/`$forwarded` are stored and returned, `$junk`/`$notjunk` move and train spam but are not stored, other unknown `$` keywords are ignored. Hide labels in Trash/Spam, keep them in the database and show them again after restore. Use keyword filters (`hasKeyword`/`notKeyword`) and label create via `Label/set` or keyword.
6. **Move correctly.** Because `maxMailboxesPerEmail:1`, send either a whole `mailboxIds` set or a patch adding the target and removing the old id; JSON-pointer-escape `~` as `~0` in keys. Expect the corrected `updated.mailboxIds` for an add-only patch. Moving needs full_access and stays inside one Mailflare mailbox; threads move only when every message id is sent; drafts go only to Trash (and from Trash back to Drafts; `$draft` is kept in Trash); sent mail cannot go to Inbox/Spam; moving to Spam trains the spam filter like the Spam button and moving out to Inbox/Archive/a folder trains Not spam; `$junk`/`$notjunk` do the same; implement undo as the inverse move (no server undo).
7. **Synchronise with states and the event source.** Keep a state per type from `/get`, `*/changes` `newState` or SSE `StateChange` (never Session `state`); on SSE `event: state` call the matching `Email/Mailbox/Thread/Label/changes` and area `*/changes` (loop `hasMoreChanges`), on `cannotCalculateChanges` do a full resync of that type or area, never use `queryChanges`. Open SSE with the same `Authorization` header as `apiUrl` via streaming fetch (never put the key in the URL), request `types=Email,Mailbox,Thread,Label` plus the area types you use (contacts `AddressBook,ContactCard`), reconnect on EOF/errors with backoff and per-type states, and poll `*/changes` every 30–60 s as fallback. Streams close after ~500 queries (measured 148 s with 30 mailboxes for mail only; area probing adds one grouped query per tick, batched with the mail probe where supported) — that is normal; unknown-only `types` sends only pings and still sends headers at once with `ping=0`.
8. **Read conservatively.** Request explicit ids (≤200, or `requestTooLarge`) and only needed properties; fetch body values and check `textBody`/`htmlBody` part types (for text-only mail `htmlBody` repeats the text part as RFC 8621 §4.1.4 describes), select the parts you want by their partIds because any fetch flag returns all available text parts, and enforce your own display limits: `maxBodyValueBytes` truncates by UTF-8 octets without splitting a codepoint. Download attachments/raw MIME through `downloadUrl`; treat `hasAttachment` as regular-attachment-only (inline files appear in `attachments` but not `hasAttachment`). Use only supported filters/sorts and `SearchSnippet/get`; unknown filters give `unsupportedFilter`, unknown operators `invalidArguments`, size filters/sorts use UTF-8 bytes plus attachments (SQL subquery), header values compare without case, and `inMailboxOtherThan` lists Mailbox ids to exclude.
9. **Write through the documented limits.** Upload each attachment (`max 10 MiB`, then draft: ≤10 files and the smaller of the advertised 20 MiB and the admin outgoing limit; any missing blob gives `blobNotFound` with all ids and creates nothing); create drafts only in Drafts with an authorized From; use `bodyValues` and `textBody`/`htmlBody` or a supported `bodyStructure`; import raw mail with `Email/import`; an upload may feed several imports and stays until the 7-day sweep, while a draft claims and removes it; Drafts special rules and full_access elsewhere. Send with `Identity/get` ids; do not schedule (future `sendAt`/hold refused); use `onSuccessUpdateEmail` (moving to Sent keeps the draft id and one message) or `onSuccessDestroyEmail` (draft deleted, sent id survives) and read the implicit `Email/set` response; avoid `onSuccessUpdateEmail` for anything else; copy Bcc from the sent record; handle AI-review `forbidden` and suppression `invalidRecipients`; `EmailSubmission/get/query` return outbound job history; never call `Email/copy/parse`.
10. **Gate unsupported features and limits.** No VacationResponse/Sieve/Quota/WebSocket/PushSubscription: hide those features and use the web dashboard for responder/import. Gate contacts and calendars by their Session capabilities: when the capability is advertised use the area methods (contacts RFC 9610; calendar per its area), when hidden (`accountNotSupportedByMethod`) or the app is off (`unknownMethod`) hide the feature; the web dashboard and CalDAV/CardDAV (Admin → General → Calendar and contacts sync; app password with `dav`; `/dav/`, `/.well-known/caldav`, `/.well-known/carddav`, collections under `/dav/calendars/<userId>/default/` and `/dav/addressbooks/<userId>/default/`) remain the fallback. The server enforces the announced limits: `maxCallsInRequest` 32, `maxObjectsInGet` 200, `maxObjectsInSet` 100 (create+update+destroy), `maxSizeRequest` 10 MiB also for chunked bodies, `maxSizeAttachmentsPerEmail` 20 MiB, name/depth/keyword/folder/label limits; page `Email/query` at 250 ids (server cap) and handle `overQuota`/`tooManyKeywords`/`tooLarge`/`requestTooLarge`. Contacts adds `maxQueryLimit` 500 and card/body/email/uid/name limits (section 2).

Traps worth putting in code comments/tests:

- Root Mailbox is not a folder; `mayCreateTopLevelMailbox:false`; create folders under root/folder only; system role names are fixed English but use `role`.
- Sort numbers are root 0, system folders 1..6, own folders 7 + stored order (the web app order); a new folder with default order reads back 7, and one created with 10 reads back 17. Clients can rely on system folders coming first.
- Mailbox ids contain `~`; `mailboxIds/<id>` keys are JSON Pointers (`~0`). Mailbox ids are opaque.
- Moving a message across Mailflare mailboxes is refused even in one account; a draft moves only to Trash, keeps `$draft` there and can be restored to Drafts; moving it anywhere else fails.
- Labels are keywords; Label objects carry `mailboxId`; `Label/get` honours `properties`; a keyword can exist in several mailboxes with different ids. `Label/get` with `ids: null` stops at 200 labels with `requestTooLarge`; use `Label/query` (default and cap 200 ids, reported as `limit` when the server chose it; no `AND`/`OR`/`NOT` operators) and pass its `ids` to `Label/get` in pages. Labels are hidden in Trash/Spam but kept and restored. Advertise both the current `https://hyprflare.app/jmap/labels` and the deprecated `https://streil.me/jmap/labels` capability names; either in `using` works.
- `$promotion` is derived and stays in Spam; `$answered`/`$forwarded` are stored like `$flagged` and also set by the server on the original message when a reply or forward is sent; `$junk`/`$notjunk` move and train the spam filter but are not stored; whole `keywords` replacement clears flags/labels.
- Moving to Spam trains `spam` and moving from Spam to Inbox/Archive/a folder trains `ham` (same `applySpamFeedback` path as the web buttons); moving Spam to Trash does not train.
- `EmailSubmission/set` leaves the draft by default; `onSuccessUpdateEmail` moving the draft to Sent folds the sent copy into it so one message remains and the draft id survives, with the sent copy's attachment rows (inline `cid` images included) moved onto the surviving message so large-file download links and read receipts keep working as long as the Sent mail; `onSuccessDestroyEmail` deletes the draft and the sent copy id survives; the implicit `Email/set` response follows only when `onSuccess*` asks for a change; future `sendAt`, envelope hold parameters and `hold` are refused; `EmailSubmission/get/query` answer from outbound jobs, only for mailboxes the key can read and in bounded batches.
- `Email/import` lets one upload feed several imports until its 7-day sweep; a draft claims the upload and makes it `404`; any missing blob in flat or structured draft creation gives `blobNotFound` with all ids and creates nothing.
- `Email/get` `htmlBody` repeats the text part for text-only mail (RFC 8621 §4.1.4); fetch flags return all available text parts; `maxBodyValueBytes` counts UTF-8 octets and never splits a codepoint; `hasAttachment` is false for inline-only.
- `Email/query`: size filters/sort use UTF-8 bodies plus attachments (SQL subquery, not cached); `header` values compare without case; unknown filter fields give `unsupportedFilter`; unknown operators or non-array conditions give `invalidArguments`; `inMailboxOtherThan` excludes only the listed Mailbox ids; `limit` is capped at 250.
- EventSource uses the same Authorization header as `apiUrl`; no query token or cookie auth; `Label` type must be requested; area event types are included by default only when their area is visible and requested, and unrequested areas cost no query; `types=Email` does no area work; `types` with only unknown names sends no state events and still flushes headers at once with `ping=0`; stream EOF after 500 queries is normal; `closeafter=state` closes immediately.
- Session `state`/`sessionState` are a hash of Session metadata and do not move on mail or area writes; data states are the `c1:` mail token or the area `j:` token from `/get`, `*/changes` or `StateChange`. Older versions returned the mail token here.
- `accountCapabilities["https://hyprflare.app/jmap/server"].authservId` is `mx.cloudflare.net` only when every domain of the visible mailboxes (and enabled alias domains) receives through Cloudflare; only the topmost matching `Authentication-Results` header counts, and only on newly received mail, never imported mail.
- Area capabilities are hidden without a hint: app off/not built means `unknownMethod`, app on but hidden for the account (`calendarEnabled:false`) means `accountNotSupportedByMethod`; `jmap` scope opens contacts/calendar even for mailbox-scoped app passwords, and shared-mailbox delegates never get the owner's book over JMAP.
- Limits are enforced: `maxObjectsInGet` 200 (all `/get`, including `Mailbox/get`), `maxObjectsInSet` 100 (all `/set` combined), `maxSizeRequest` also for chunked bodies, `maxSizeAttachmentsPerEmail` 20 MiB; root `totalThreads`/`unreadThreads` count distinct threads once, not as a sum of places.

Small test plan for the provider (run against a test account; all requests with `Authorization: Bearer <app password>` and `Origin` on session-API setup):

1. **Session:** `GET /.well-known/jmap` no auth (`301` + `Location`), then with key (`200`; capabilities include `https://hyprflare.app/jmap/server` with name/version and both labels names, no vacation/sieve/quota/websocket/push; `accounts` key matches account id). Wrong key `401`; Basic with key `200`; account password `401`.
2. **Mailbox tree/rights:** `Mailbox/get` has root(s) + six roles + folders; create parent/child with `Mailbox/set`; duplicate case variant gives `invalidProperties name`; 11th nested folder fails; read-only shared root has only `mayReadItems`; `Mailbox/query sortAsTree` returns expected hierarchy.
3. **Move/labels:** import or create a message; move with whole `mailboxIds`, add+remove patch (escape `~0`), add-only patch (check corrected `mailboxIds`), remove-only (`invalidProperties`), two mailboxes (`tooManyMailboxes`); move thread member leaves other; label create `Label/set`, add keyword, rename keeps keyword, change keyword reports `Email/changes`, move to Trash hides label and filters, restore brings it back, destroy label keeps mail.
4. **Sync/push:** read state; make a change; `Email/changes`/`Mailbox/changes` report it (counts-only `updatedProperties`); `Email/queryChanges` gives `cannotCalculateChanges`; open EventSource with `types=Email,Label`; initial state has Label; make a change and assert event arrives within ~3 s; `closeafter=state` closes after first event; reconnect with state after EOF. (Do not run the 500-query close test unless you have 2–3 minutes; 30 mailboxes/148 s is normal.)
5. **Read/search:** `Email/get` with body values/attachments; attachment download matches bytes; inline-only `hasAttachment:false`; search supported filters/sorts including `$answered`/`$forwarded` keywords and thread filters/sorts, `SearchSnippet/get`, unknown header `unsupportedFilter`, bad keyword `invalidProperties`.
6. **Write/submit:** upload, create draft in Drafts, verify `created` attachments and From authorization; submit with `Identity/get` id without `onSuccess*` and assert draft stays, sent copy in Sent with Bcc/body/attachments; submit another draft with `onSuccessUpdateEmail` moving it to Sent and removing `$draft`, assert the implicit `Email/set` response, one message remains, draft id survives in Sent; submit with `onSuccessDestroyEmail` and assert the implicit `Email/set` destroyed the draft while the sent copy survives; test future `sendAt`/hold refusal and AI review/suppression refusal leaves draft; test `EmailSubmission/get`/`query`; `Email/import` two entries with one upload, raw blob identical, upload still readable, then a draft with it makes the upload `404`; `VacationResponse/get`, `Email/copy`, `Email/parse` give `unknownMethod`.
