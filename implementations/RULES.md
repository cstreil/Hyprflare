# Better inbox rules

Started 2026-12-31. This is about rules of one mailbox (`routing_rules.scope = 'mailbox'`). Domain rules stay as they are.

## What stays

- Every existing rule keeps its exact behaviour, and old API requests keep working.
- The first matching rule decides, unless that rule says "also check later rules" (new, off by default).
- Spam and Trash rules run before all others. Forwarding is decided while the mail is received, so a forwarding rule cannot look at the body, attachments or size.
- Rules never forward mail that is already stored.

## What a rule can do

- **Name** and an on/off switch.
- **Conditions**: 1 to 10, joined by *all* or *any*.

| Field | Meaning | Operators |
| --- | --- | --- |
| `email` | sender or recipient address (as today) | text |
| `sender` | sender address | text |
| `sender_name` | sender's display name | text |
| `recipient` | envelope recipient, To and Cc addresses | text |
| `title` | subject | text |
| `content` | body | text |
| `attachment` | has a real attachment, not an inline image | `is`, `is_not` |
| `size` | whole message in KB | `greater`, `less` |
| `mail_type` | newsletter or promotional mail (as today) | `is`, `is_not` |

Text operators: `contains`, `not_contains`, `exact`, `not_exact`, `starts_with`, `ends_with`. No regular expressions here. A negative operator on a field with several values means that none of them matches. An unknown or broken condition never matches, also not when negated, and makes an *all* rule fail.

- **Actions**, several at once: move to one place (folder, archive, spam, trash) or stay in the inbox, add labels, mark as read, star, forward (with or without a copy). Spam and Trash exclude every other action. When a forward keeps a copy, the rule's other actions apply to that copy; without a copy there are none.
- **Also check later rules**. Later rules add labels and flags; the first rule that names a place decides the place.
- **Order**: rules run in the order the list shows. The list says that Spam and Trash rules come first.

## Storage

Two nullable text columns on `routing_rules`:

- `conditions`: `{"match":"all"|"any","items":[{"field","operator","value"}]}`
- `options`: `{"archive":true,"markRead":true,"star":true,"continue":true}`, only true values, null when none

A rule that the old columns can express (one condition, old field and operator, no options) is stored in the old form with both columns null. For every other rule `match_value` and `pattern` are empty strings: an older version of the server never matches an empty value, so after a rollback such a rule does nothing instead of too much. `folder_id`, `label_ids`, `action`, `forward_to`, `keep_copy`, `priority`, `enabled` and `name` keep their meaning and place, so deleting folders and labels works as before. A rule left without any action is switched off.

A database without the new columns behaves as today: `selectRoutingRules` reads the rows without them.

## API

`GET /api/routing-rules?mailboxId=` returns the rows as today plus normalized fields, in running order: `match`, `conditions` (always filled, also for old rows) and `actions`.

`POST /api/routing-rules` and `PATCH /api/routing-rules/:id` accept the old body, or:

```ts
type RuleDefinition = {
	mailboxId: string;
	name?: string | null;
	enabled?: boolean;
	match: "all" | "any";
	conditions: { field: RuleField; operator: RuleOperator; value: string }[];
	actions: {
		place: "inbox" | "archive" | "spam" | "trash" | `folder:${string}` | null; // null: names no place
		labelIds: string[];
		markRead: boolean;
		star: boolean;
		forwardTo: string | null;
		keepCopy: boolean;
	};
	continueRules: boolean;
	stepUpToken?: string;
};
```

"inbox" and null both leave the mail in the inbox; "inbox" is stored as null. A definition needs at least one action.

- `PATCH /api/routing-rules/:id/enabled` `{ enabled }`. Turning on a forward to an outside address needs the same proof as creating it.
- `PUT /api/routing-rules/order` `{ mailboxId, ruleIds }`: all mailbox rules of that mailbox, else 409.
- `POST /api/routing-rules/apply` `{ mailboxId, ruleIds? , definition?, scope, dryRun, cursor? }` with either saved rules (none given: all enabled ones, in their order) or one unsaved definition.
  - `scope`: `inbox`, `folder:<id>`, `archive`, or `all` (inbox, archive and all folders; never sent, drafts, spam, trash).
  - One call checks a bounded number of messages, newest first, and answers `{ checked, matched, changed, sample, undoToken?, nextCursor }`. `sample` holds up to 20 matches (id, from, subject, date, what would happen). The client repeats until `nextCursor` is null.
  - `dryRun` changes nothing. Changes go through the normal message actions, so each batch can be undone and every message stays in exactly one place. Applying teaches the spam filter nothing. Forwards are skipped and the answer says so.

All routes need `canManage` on the mailbox.

## Web app

- Settings, *Rules & Routing*: name or a readable sentence, on/off switch, order by dragging and by *Move up* / *Move down*.
- Dialog: conditions as rows with *add* and *remove*, all/any, actions as switches, later rules. *Test* shows how many existing messages match and the first ones before saving. After saving, *Apply to existing mail* asks for the scope, shows the preview, progress, result and *Undo*.
- A message's menu has *Create rule*, which opens the dialog with the sender filled in.
- Everything works at 390 px, by keyboard and right to left.

The assistant and the MCP tool `create_inbox_rule` accept the new conditions and actions, except forwarding, as today.
