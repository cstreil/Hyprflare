# Calendar

Create events, invite guests and see your calendar in other apps.

## Create an event

1. Open **Calendar** from the apps menu.
2. Select **New event**.
3. Add a title, start and end.
4. Optional: **Repeat**, **Reminder**, guests, location, description, color.
5. Select **Create event**.

Guests you add get an email invitation when a sending mailbox is chosen. Replies show on the event.

## Several calendars

The **Calendars** list in the side panel shows your calendars. Each one has a coloured check box to show or hide it, and a menu with **Edit calendar**, **Show only this**, **Make default** and **Delete calendar**. Hidden calendars disappear from the web views and the upcoming list; reminders, sync and subscription feeds go on. Hiding is remembered after reload.

- **New calendar:** Select **+** next to **Calendars**. Give it a name, a colour and whether it **Counts as busy for bookings**.
- **Default calendar:** New events, invitations and bookings go to the default calendar. The default calendar cannot be deleted.
- **Delete calendar:** Choose whether its events move to another calendar or are deleted with it; the default calendar is preselected as the move target. Large calendars are processed in pages with the remaining event count shown, and the delete can be repeated if the connection drops. Guests are not told and no cancellations are sent.
- **Hidden calendars:** Unchecking a calendar hides its events from every view and from Upcoming; a link to an event in a hidden calendar still opens it and says that its calendar is hidden.
- **Event editor:** With more than one calendar, pick the calendar in the event editor. The colour row starts with **Calendar color** (selected for new events) followed by the palette for an event colour of its own.
- **Agenda and details:** The agenda details name the calendar when you have more than one. On a phone, the Calendars list is in the menu.
- **Phones and other apps:** Colours from phones can be any hex value; event blocks and markings stay readable in light and dark.

## Change events

- Drag an event, or resize it, to change its time.
- When you edit or delete a repeating event, you can apply it to future occurrences.
- Change the event's colour by choosing **Calendar color** or picking one from the palette.

Switch between **Day**, **Week**, **Month** and **Agenda** views.

## Get reminders

Choose a **Reminder**, from at time of event to 1 week before. Reminders are push notifications: turn them on under **Settings → Inbox → Notifications**.

## Show it in Google Calendar, Outlook or iPhone

1. Open **Calendar options → Connect to a calendar app**.
2. Choose **All calendars** or one calendar, then select **Create link** and copy it. **It is shown only once.**
3. Add it in your app:

| App | Where |
| --- | --- |
| Google Calendar | Other calendars → + → From URL |
| Outlook | Add calendar → Subscribe from web |
| iPhone | Settings → Calendar → Accounts → Add Subscribed Calendar |

The link only reads your events. Anyone with it can see them. To stop sharing, delete the **Calendar subscription** key under **Settings → API keys**.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Some invitations could not be sent" | The event is saved. Check the guest addresses. |
| No Calendar app | Ask your admin to turn it on for your account |
| "Calendar changes are not available yet" | An administrator still has to apply the database update. |

## Related

- [Booking pages](booking.md)
