# Folders and labels

Decided 2026-12-30: folders are the main way to file mail, labels are an addition, and a label belongs to a single message.

## Model

- Every message is in exactly one place: a system folder (inbox, sent, drafts, archive, spam, trash) or one folder the person made.
- Folders nest, at most 10 levels and 250 per mailbox. A name is unique among its siblings, ignoring case.
- A message has any number of labels. Labels have a name and a colour, belong to a mailbox and do not nest.
- Filing never touches labels, labelling never moves mail. Trash and spam keep labels in the database and do not show them.

### Place of a message

`messages.folder_id` decides first, `messages.status` second:

| `folder_id` | `status` | Place |
| --- | --- | --- |
| set | `received` or `sent` | that folder |
| null | `received`, `sent`, `draft`, `archived`, `spam`, `trash` | the system folder of that status |

- `folder_id` is never set together with `draft`, `archived`, `spam` or `trash`. Every action that sets such a status clears it (they do so today).
- Moving a message into a folder sets `folder_id`; from the archive, spam or trash it also gives back `received` or `sent` by `direction`. Today the action always writes `received`, also for sent mail.
- Sent and every other system view must test `folder_id IS NULL`. Inbox, promotions and snoozed do already.
- One helper in core builds this condition for SQL and one for loaded rows; routes, counts, navigation, badge, JMAP and list membership use it instead of their own copies.

## Schema

`folders` becomes what its name says again: `+ parent_id` (self reference, null at the top), `+ sort_order`; the unique index on `(mailbox_id, name)` goes, because databases treat null parents as different: siblings are checked in the service, inside one transaction or batch. `color` stays as optional folder colour.

New tables, in all three dialects, bundles and backup lists:

- `labels`: `id`, `user_id`, `mailbox_id`, `name`, `color`, `keyword`, `sort_order`, `created_at`; unique `(mailbox_id, keyword)`.
- `message_labels`: `label_id`, `message_id`, `mailbox_id`, `created_at`; primary key `(label_id, message_id)`, index `(message_id)`.
- `routing_rules`: `+ label_id`.

Migration of data: every row of `folders` is a label today. Copy it to `labels` with the same id, expand `conversation_labels` to `message_labels` for all messages of the thread, set `routing_rules.label_id` from `folder_id`, then remove the copied rows from `folders`. Rows that `email_client_folders` or a message's `folder_id` names stay as folders. `conversation_labels` stays unused, for older backups. The owner's server holds no label and no such message, so nothing changes there.

JMAP change log: triggers for `message_labels`, and for `messages.folder_id` where the present ones do not cover it. Databases without triggers keep the documented limit.

## Behaviour in the web app

- Navigation: system folders, then *Ordner* as a tree, then *Labels*. A closed folder shows the unread count of its subtree, an open one its own.
- Drop mail on a folder: move. Drop on a label: add the label, the mail stays. Drop a folder on a folder: nest. This replaces 1.101.0, where a drop on a label archived.
- `v` opens *Verschieben nach* with a search field and *Neuer Ordner*; `l` opens the labels.
- A row in conversation view moves the messages it stands for in the folder shown. A new reply arrives in the inbox.
- Archive, delete and spam work inside folders. The list of a folder does not include its subfolders; search does, with `in:Folder`.
- Delete a folder: it and its subfolders go, their mail goes to the archive or to the trash, as the person chooses. Default: archive.
- Undo covers moves, labels, and deleting an empty folder.
- `/folders/<id>` is a page again, `/labels/<id>` stays.

## Rules, import, assistant

- A rule can move to a folder and add labels. The larger rework of rules (several conditions, existing mail) is its own project.
- Import into a folder keeps working and becomes visible; Takeout and IMAP import create nested folders from paths, Gmail labels beyond the first become labels.
- The assistant's `move_to_folder` works again; `add_label` is new.
- Export writes the folder path and labels as headers.
- `applyFolderLabel` stays in the SDK for published plugins. It files the mail into the folder, which is what the external accounts plugin means by it. That plugin already pushes `folder_id` changes back to the remote account.

## JMAP

- Folders are Mailboxes with `parentId`, `sortOrder` and `role: null`; `Mailbox/set` creates, renames, moves, sorts and destroys (`mailboxHasChild`, `mailboxHasEmail`, `onDestroyRemoveEmails`). `mayCreateChild` follows the rights. `maxMailboxDepth` becomes 11, because the account's mailbox is the first level.
- `mailboxIds` holds exactly one id, as `maxMailboxesPerEmail: 1` says already. A patch that adds one and removes the other is a move.
- Labels are keywords on the Email. The keyword is made from the name once (`Rechnungen 2026` to `rechnungen-2026`) and survives a rename. A keyword no label has, and that does not start with `$`, makes a label of that name. `hasKeyword` and `notKeyword` filter by it.
- Name, colour and order of labels: own capability `https://streil.me/jmap/labels` with `Label/get`, `Label/changes` and `Label/set` (`id`, `name`, `color`, `keyword`, `sortOrder`). It is only a name, nothing is served there; the standard asks for a domain the author controls. Clients that do not know it see plain keywords.

### Hyprpost

Its repository is not touched from here. Its own agent adds Hyprflare as a provider, from a report on how Hyprflare behaves over JMAP (step 6). It reads `parentId` and shows full paths already; labels arrive as keywords and through the capability above.

## Steps

Each step is a commit series with tests, green before the next begins. Steps 1 to 4 go live together, because the schema and the web app depend on each other.

1. **Core model**: schema, migrations for three dialects, place helper, folder and label services, actions with undo, counts. Tests on SQLite, PostgreSQL and MariaDB, among them the data migration with labels, rules and external accounts.
2. **Routes and rules**: folders, labels, list, counts, navigation, search, rules, import, export, assistant, public API. Old API fields stay readable.
3. **Web app**: tree, drag and drop, move and label menus, folder page, rule form, phone.
4. **JMAP**: mailboxes, keywords, changes, own label capability; tests against the RFC cases and the client code of Hyprpost.
5. **Review and trial**: independent review for lost mail, permissions on shared mailboxes and speed on 50 000 messages; test instance for the owner; backup of the database; then live, with one database update.
6. **Report for Hyprpost**: `docs/jmap-clients.md`, what a client sees and must do: session and limits, folders, labels, moves, push and its delay, submission, errors, differences from Fastmail and Stalwart, each statement checked against the running server, with example requests and answers.

## Risks

| Risk | Answer |
| --- | --- |
| Mail that no view shows (`folder_id` of a deleted folder, or a status the views miss) | One place helper; a test that sums all places and compares with the number of messages; the foreign key sets null, and deleting a folder moves its mail first |
| Loops and lost branches in the tree | The service checks the ancestors on every move; the tree draws orphans at the top |
| D1 limits of 100 parameters and slow counts | Counts in one grouped query; the subtree is added up in memory, not by recursive SQL |
| Going back after the update | The old version reads `folders` as labels: it would show the new folders as empty labels. Therefore a backup and D1 time travel before the update |
| Updates from upstream | Labels are upstream's model; merges in this area need work by hand |

## Not included

Sharing single folders, automatic rules per folder, folder icons, nested labels, saved searches.
