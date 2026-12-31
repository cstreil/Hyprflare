# Organizing your mail

Sort mail with folders and rules, find it with search, and clear your inbox.

## Folders and labels

- **Folders** nest up to 10 levels and hold mail, like folders in a desktop mail app. A folder shows its own mail; a closed folder shows the unread count of its subfolders too. Drag a folder onto another to nest it.
- **Labels** are colored names on messages. A label never moves mail; one message can have several labels.
- Drag mail onto a folder to move it, or onto a label to add that label and leave the mail where it is.
- In a message list, press `v` for **Move to folder** (with search and **New folder**) or `l` for labels. A conversation row moves or labels the messages it shows.
- Delete a folder to remove it and its subfolders; choose **Archive** (default) or **Trash** for its mail. **Undo** restores moves, label changes and deleting an empty folder.
- Trash and Spam keep labels hidden; they come back when the mail returns to another folder.

## Create a folder or label

1. In the sidebar, select **Create folder** or **Create label**.
2. Enter a name and pick a color.

Folders and labels belong to a mailbox. Two folders in the same place cannot share a name, ignoring case. A mailbox holds up to 250 folders nested at most 10 levels deep, and up to 500 labels.

## Sort mail automatically

1. Open **Settings → Rules & Routing**.
2. Select **New rule**.
3. Choose the **Field**, **Match** (contains or exact) and **Value**.
4. Choose a **Destination** and/or labels to add, then **Create rule**.

Rules apply to the selected mailbox. A rule can move mail into a folder and add several labels at once. Spam and Trash rules run before folder and label rules, so blocking a sender always wins. Forwarding rules can match sender, recipient or title only, and the address must be a verified Cloudflare destination. Turn on **Also keep a copy** to keep the mail.

Deleting a folder or label that a rule uses clears it from the rule; a rule left with no destination is switched off.

To catch marketing mail, match **Newsletter or promotional mail**.

## Search

Press `/` and type.

| Search | Finds |
| --- | --- |
| `invoice` | Words starting with "invoice" |
| `"private window"` | The exact phrase |
| `-word` | Mail without the word |
| `from:maya`, `to:sam`, `subject:report` | One field |
| `has:attachment` | Mail with files |
| `is:unread`, `is:read`, `is:starred` | By status |
| `label:Rechnungen`, `label:"Q3 Orders"` | Mail with that label, ignoring case |
| `in:inbox`, `in:sent`, `in:archived`, `in:drafts`, `in:spam`, `in:trash` | One system folder |
| `in:Finanzen`, `in:"Finanzen/Steuer"` | A folder by path, including subfolders, ignoring case |
| `after:2026-09-01`, `before:2026-09-30` | By date |

Examples: `in:"Finanzen/Steuer" label:Rechnungen is:unread`, `in:sent has:attachment`.

## Clear your inbox

| Action | Shortcut | Result |
| --- | --- | --- |
| Archive | `e` | Moves to **Archived** |
| Delete | `#` | Moves to **Trash** |
| Report spam | `!` | Moves to **Spam** and trains the filter |
| Snooze | | Hides until the time you choose; find it in **Snoozed** |
| Star | | Lists it in **Starred** |
| Unsubscribe | | Asks the sender to remove you |

Shortcuts work when enabled under **Settings → Inbox → Shortcuts**. Most actions show **Undo**.

## Empty Trash and Spam

Select **Empty** in the folder, or set **Settings → Inbox → Trash and Spam clean-up**. **Deleted mail cannot be recovered.**

## Export a mailbox

**Settings → Export → Download .mbox** saves headers and message text. Attachments are not included. The export writes the folder path (`X-Hyprflare-Folder`) and labels (`X-Hyprflare-Labels`) on each message; importing the file into Mailflare recreates the nested folders, labels, read and star state.

## Related

- [Spam protection](../spam-protection.md)
- [Promotions](../promotions.md)
- [Import from Google](../import.md)
