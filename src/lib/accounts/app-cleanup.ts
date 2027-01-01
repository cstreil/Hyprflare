import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { isMissingTableError } from "@/lib/database-errors";
import { calendarEvents, calendarOptions, davCalendarObjects, davCollections, driveItems, mailboxes, messageAttachments, messages } from "@/db/schema";
import { deleteDriveItems } from "@/lib/drive/access";
import { deleteUnreferencedObjects } from "@/lib/drive/shared-objects";
import { driveObjectKey } from "@/lib/drive/utils";
import { newId } from "@/lib/ids";
import { calendarMultipleReady, calendarSchemaReady, defaultCalendarUid } from "@/lib/calendar/uid";
import { calendarCollectionIdForSlug, calendarSlugFromCollectionId } from "@/lib/dav/changes";
import { readEventOrganizer } from "@/lib/calendar/invite-body";
import { listOwnAddresses } from "@/lib/calendar/invite-store";
import { normalizeInviteSender } from "@/lib/calendar/invite-rules";
import { calendarEventIsOrigin } from "@/lib/calendar/origin";
import { removeMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";

/*
 * What each app does about an account event. The apps register these through `account.events`
 * (extensions/plugin-app-*), the system only fires the event (src/lib/apps/registers.ts).
 */

const CHUNK = 50;

function chunks<T>(items: T[], size = CHUNK): T[][] {
	const out: T[][] = [];
	for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
	return out;
}

/** Email: mail routing rules, raw messages and attachment objects of the account's mailboxes. */
export async function cleanupEmailData(env: CloudflareEnv, userId: string): Promise<void> {
	const db = getDb(env);
	const owned = await db.select().from(mailboxes).where(eq(mailboxes.userId, userId));
	for (const mailbox of owned) {
		try {
			await removeMailboxDomainRouting(env, db, mailbox);
		} catch (error) {
			console.error("Account purge: could not remove routing", { mailboxId: mailbox.id, error });
		}
	}
	for (const mailbox of owned) {
		const raw = await db.select({ key: messages.rawR2Key }).from(messages).where(and(eq(messages.mailboxId, mailbox.id), isNotNull(messages.rawR2Key)));
		const attachments = await db.select({ id: messageAttachments.id, key: messageAttachments.r2Key }).from(messageAttachments).innerJoin(messages, eq(messages.id, messageAttachments.messageId)).where(eq(messages.mailboxId, mailbox.id));
		const rawKeys = raw.map((row) => row.key).filter((key): key is string => !!key);
		for (const group of chunks(rawKeys, 500)) await env.BUCKET.delete(group);
		// Another user's Drive item may share an attachment object.
		await deleteUnreferencedObjects(env, db, attachments.map((row) => row.key), { attachmentIds: attachments.map((row) => row.id) });
	}
}

/** Drive: the account's files and folders, with the stored objects nobody else references. */
export async function cleanupDriveData(env: CloudflareEnv, userId: string): Promise<void> {
	const db = getDb(env);
	const rootItems = await db.select().from(driveItems).where(and(eq(driveItems.ownerId, userId), isNull(driveItems.parentId)));
	if (rootItems.length) await deleteDriveItems(env, rootItems);
}

/**
 * Drive, for "Remove data": every account's files, with the stored objects nobody else references, before the tables go.
 * Stops when a round removes nothing more (rows that cannot be reached from a top-level folder stay for the table drop).
 */
export async function cleanupAllDriveData(env: CloudflareEnv): Promise<void> {
	const db = getDb(env);
	let previous = "";
	for (let round = 0; round < 2000; round += 1) {
		let owners: string[];
		try {
			owners = (await db.selectDistinct({ id: driveItems.ownerId }).from(driveItems).limit(50)).map((row) => row.id).sort();
		} catch (error) {
			// Already removed.
			if (isMissingTableError(error)) return;
			throw error;
		}
		const key = owners.join(",");
		if (!owners.length || key === previous) return;
		previous = key;
		for (const ownerId of owners) await cleanupDriveData(env, ownerId);
	}
}

/**
 * Drive: hands the files (documents included) to another account. Items that sat at the top level go into a folder on the
 * receiving account so they do not mix with its own files.
 */
export async function transferDriveData(env: CloudflareEnv, fromId: string, fromName: string, toId: string): Promise<void> {
	const db = getDb(env);
	const items = await db.select().from(driveItems).where(eq(driveItems.ownerId, fromId));
	if (!items.length) return;
	// Stored objects are keyed by owner unless the row records its key, so pin the key before the owner changes.
	for (const row of items) {
		if (row.kind === "file" && !row.r2Key) await db.update(driveItems).set({ r2Key: driveObjectKey(fromId, row.id) }).where(eq(driveItems.id, row.id));
	}
	const folderId = newId();
	await db.insert(driveItems).values({ id: folderId, ownerId: toId, parentId: null, kind: "folder", name: `Files from ${fromName}`.slice(0, 255) });
	const rootIds = items.filter((row) => !row.parentId).map((row) => row.id);
	for (const ids of chunks(rootIds)) await db.update(driveItems).set({ parentId: folderId }).where(inArray(driveItems.id, ids));
	await db.update(driveItems).set({ ownerId: toId }).where(and(eq(driveItems.ownerId, fromId), isNull(driveItems.uploadId)));
}

type TransferRow = {
	id: string;
	calendarId?: string | null;
	uid?: string | null;
	organizer?: string | null;
	attendees?: string | null;
	inviteSender?: string | null;
	responseStatus?: string | null;
	inviteMessageId?: string | null;
};
type TransferObject = { id: string; name: string; uid: string; body: string | null };

function replaceBodyUid(body: string | null | undefined, uid: string): string | null | undefined {
	if (!body) return body;
	return body.replace(/(^|\r?\n)(UID(?:;[^:\r\n]*)?:)[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/g, (_all, lead, prop) => `${lead}${prop}${uid}`);
}

function organizerOwnsTransferRow(row: TransferRow | undefined, body: string | null | undefined, own: Set<string>): boolean {
	if (!row) return false;
	return calendarEventIsOrigin({
		id: row.id,
		organizer: row.organizer,
		attendees: row.attendees,
		inviteSender: row.inviteSender,
		responseStatus: row.responseStatus,
		inviteMessageId: row.inviteMessageId,
	}, own, { organizerFromBody: readEventOrganizer(body) });
}

/** A stable handover slug derived from the old collection id, so the receiver's own calendars never collide. */
function handoverCalendarSlug(collectionId: string): string {
	let first = 0x811c9dc5;
	let second = 0x9e3779b9;
	for (let index = 0; index < collectionId.length; index += 1) {
		const code = collectionId.charCodeAt(index);
		first = Math.imul(first ^ code, 0x01000193);
		second = Math.imul(second ^ code, 0x85ebca6b);
	}
	return `h-${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

/** Creates the receiving account's copies of the sender's further calendars and copies their visibility/availability options. */
async function provisionHandoverCalendars(db: AppDatabase, fromId: string, toId: string): Promise<Map<string, string>> {
	const rows = await db
		.select({
			id: davCollections.id,
			displayName: davCollections.displayName,
			description: davCollections.description,
			color: davCollections.color,
			sortOrder: davCollections.sortOrder,
			deadProps: davCollections.deadProps,
		})
		.from(davCollections)
		.where(and(eq(davCollections.userId, fromId), eq(davCollections.kind, "calendar")));
	const map = new Map<string, string>();
	const now = new Date();
	for (const row of rows) {
		const oldSlug = calendarSlugFromCollectionId(fromId, row.id);
		if (!oldSlug || oldSlug === "default") continue;
		let slug = handoverCalendarSlug(row.id);
		if (slug === oldSlug) slug = `${slug}-2`;
		const targetId = calendarCollectionIdForSlug(toId, slug);
		if (!targetId) continue;
		map.set(row.id, targetId);
		const [existing] = await db
			.select({ id: davCollections.id })
			.from(davCollections)
			.where(and(eq(davCollections.id, targetId), eq(davCollections.userId, toId)))
			.limit(1);
		if (!existing) {
			await db.insert(davCollections).values({
				id: targetId,
				userId: toId,
				kind: "calendar",
				displayName: row.displayName,
				description: row.description,
				color: row.color,
				sortOrder: row.sortOrder,
				deadProps: row.deadProps,
				createdAt: now,
				updatedAt: now,
			}).onConflictDoNothing();
		}
	}
	const oldIds = [...map.keys()];
	if (oldIds.length) {
		const options = await db
			.select({ collectionId: calendarOptions.collectionId, isVisible: calendarOptions.isVisible, inAvailability: calendarOptions.inAvailability })
			.from(calendarOptions)
			.where(and(eq(calendarOptions.userId, fromId), inArray(calendarOptions.collectionId, oldIds)));
		for (const option of options) {
			const targetId = map.get(option.collectionId);
			if (!targetId) continue;
			// The new owner's default stays; only visibility and booking availability come along.
			await db.insert(calendarOptions).values({
				collectionId: targetId,
				userId: toId,
				isVisible: option.isVisible,
				inAvailability: option.inAvailability,
				isDefault: false,
			}).onConflictDoNothing();
		}
	}
	return map;
}

/**
 * Calendar: hands the account's events (and their stored DAV bodies) to another account, in pages so one large
 * account cannot time out. Rows created by a booking or a shared invitation can share a UID across accounts.
 * A collision keeps the UID on the organizer's row and renames the invitee copy (`<id>@mailflare`); if both
 * are invitee copies the receiver's row keeps its UID.
 */
export async function transferCalendarData(env: CloudflareEnv, fromId: string, toId: string): Promise<void> {
	const db = getDb(env);
	const ready = await calendarSchemaReady(env);
	const multipleReady = ready && await calendarMultipleReady(env);
	const targetCollection = `cal:${toId}`;
	const handoverCalendars = multipleReady ? await provisionHandoverCalendars(db, fromId, toId) : null;
	const ownFrom = await listOwnAddresses(db, fromId);
	const ownTo = await listOwnAddresses(db, toId);
	for (;;) {
		const rows = (ready
			? await db.select({
				id: calendarEvents.id,
				uid: calendarEvents.uid,
				organizer: calendarEvents.organizer,
				attendees: calendarEvents.attendees,
				inviteSender: calendarEvents.inviteSender,
				responseStatus: calendarEvents.responseStatus,
				inviteMessageId: calendarEvents.inviteMessageId,
				...(multipleReady ? { calendarId: calendarEvents.calendarId } : {}),
			}).from(calendarEvents).where(eq(calendarEvents.userId, fromId)).orderBy(calendarEvents.id).limit(CHUNK)
			: await db.select({ id: calendarEvents.id }).from(calendarEvents).where(eq(calendarEvents.userId, fromId)).orderBy(calendarEvents.id).limit(CHUNK)
		) as TransferRow[];
		if (!rows.length) return;
		const ids = rows.map((row) => row.id);
		const objects = await db.select({ id: davCalendarObjects.id, name: davCalendarObjects.name, uid: davCalendarObjects.uid, body: davCalendarObjects.body }).from(davCalendarObjects)
			.where(and(eq(davCalendarObjects.userId, fromId), inArray(davCalendarObjects.id, ids))) as TransferObject[];
		const objectsById = new Map(objects.map((object) => [object.id, object]));
		const allUids = [...new Set([...rows.map((row) => row.uid), ...objects.map((object) => object.uid)].filter((uid): uid is string => !!uid))];
		const targetRowsByUid = new Map<string, TransferRow>();
		const targetRowsById = new Map<string, TransferRow>();
		const targetObjectsByUid = new Map<string, TransferObject>();
		const targetObjectsById = new Map<string, TransferObject>();
		const targetUids = new Set<string>();
		const targetObjectUids = new Set<string>();
		const targetNames = new Set<string>();
		for (const part of chunks(allUids, 40)) {
			if (ready) {
				const found = await db.select({ id: calendarEvents.id, uid: calendarEvents.uid, organizer: calendarEvents.organizer, attendees: calendarEvents.attendees, inviteSender: calendarEvents.inviteSender, responseStatus: calendarEvents.responseStatus, inviteMessageId: calendarEvents.inviteMessageId })
					.from(calendarEvents).where(and(eq(calendarEvents.userId, toId), inArray(calendarEvents.uid, part))) as TransferRow[];
				for (const row of found) {
					if (!row.uid) continue;
					targetUids.add(row.uid);
					targetRowsByUid.set(row.uid, row);
					targetRowsById.set(row.id, row);
				}
			}
			const foundObjects = await db.select({ id: davCalendarObjects.id, name: davCalendarObjects.name, uid: davCalendarObjects.uid, body: davCalendarObjects.body })
				.from(davCalendarObjects).where(and(eq(davCalendarObjects.collectionId, targetCollection), inArray(davCalendarObjects.uid, part))) as TransferObject[];
			for (const object of foundObjects) {
				targetObjectUids.add(object.uid);
				targetObjectsByUid.set(object.uid, object);
				targetObjectsById.set(object.id, object);
			}
		}
		if (ready) {
			const missingIds = [...targetObjectsById.keys()].filter((id) => !targetRowsById.has(id));
			for (const part of chunks(missingIds, 45)) {
				const found = await db.select({ id: calendarEvents.id, uid: calendarEvents.uid, organizer: calendarEvents.organizer, attendees: calendarEvents.attendees, inviteSender: calendarEvents.inviteSender, responseStatus: calendarEvents.responseStatus, inviteMessageId: calendarEvents.inviteMessageId })
					.from(calendarEvents).where(and(eq(calendarEvents.userId, toId), inArray(calendarEvents.id, part))) as TransferRow[];
				for (const row of found) {
					targetRowsById.set(row.id, row);
					if (row.uid) targetRowsByUid.set(row.uid, row);
				}
			}
		}
		if (objects.length) {
			for (const found of await db.select({ name: davCalendarObjects.name }).from(davCalendarObjects).where(and(eq(davCalendarObjects.collectionId, targetCollection), inArray(davCalendarObjects.name, objects.map((object) => object.name))))) targetNames.add(found.name);
		}
		const usedUids = new Set([...targetUids, ...targetObjectUids, ...allUids]);
		const usedNames = new Set(targetNames);
		const now = new Date();
		for (const row of rows) {
			const object = objectsById.get(row.id);
			const sourceOrganizer = organizerOwnsTransferRow(row, object?.body, ownFrom);
			const sourceUids = [row.uid, object?.uid].filter((uid): uid is string => !!uid);
			const collidingTargets = new Map<string, { row: TransferRow; organizer: boolean; object?: TransferObject }>();
			for (const uid of sourceUids) {
				const targetRow = targetRowsByUid.get(uid);
				if (targetRow) {
					const targetObject = targetObjectsById.get(targetRow.id);
					collidingTargets.set(targetRow.id, { row: targetRow, organizer: organizerOwnsTransferRow(targetRow, targetObject?.body, ownTo), object: targetObject });
				}
				const targetObject = targetObjectsByUid.get(uid);
				if (targetObject) {
					const targetRow = targetRowsById.get(targetObject.id) ?? { id: targetObject.id };
					collidingTargets.set(targetObject.id, { row: targetRow, organizer: organizerOwnsTransferRow(targetRow, targetObject.body, ownTo), object: targetObject });
				}
			}
			let renamedUid: string | null = null;
			if (collidingTargets.size) {
				const targetOrganizer = [...collidingTargets.values()].some((entry) => entry.organizer);
				if (sourceOrganizer && !targetOrganizer) {
					// The transferred row is the organizer's copy: it keeps the UID; the receiver's invitee copy moves.
					for (const entry of collidingTargets.values()) {
						const targetId = entry.row.id;
						let candidate = defaultCalendarUid(targetId);
						let suffix = 1;
						while (usedUids.has(candidate)) candidate = `${targetId}-${suffix++}@mailflare`;
						usedUids.add(candidate);
						if (ready && entry.row.uid != null) await db.update(calendarEvents).set({ uid: candidate, updatedAt: now }).where(and(eq(calendarEvents.id, targetId), eq(calendarEvents.userId, toId)));
						if (entry.object) {
							const body = replaceBodyUid(entry.object.body, candidate);
							await db.update(davCalendarObjects).set({
								uid: candidate,
								...(body !== null && body !== undefined ? { body } : {}),
								updatedAt: now,
							}).where(and(eq(davCalendarObjects.id, entry.object.id), eq(davCalendarObjects.userId, toId)));
						}
					}
				} else {
					let candidate = defaultCalendarUid(row.id);
					let suffix = 1;
					while (usedUids.has(candidate)) candidate = `${row.id}-${suffix++}@mailflare`;
					usedUids.add(candidate);
					renamedUid = candidate;
					// Only rows that already had a uid get rewritten by the transfer; NULL legacy rows stay for the backfill.
					if (ready && row.uid != null) await db.update(calendarEvents).set({ uid: candidate, updatedAt: now }).where(and(eq(calendarEvents.id, row.id), eq(calendarEvents.userId, fromId)));
				}
			}
			if (object) {
				let name = object.name;
				if (usedNames.has(name)) {
					name = defaultCalendarUid(row.id).replace("@mailflare", ".ics");
					let suffix = 1;
					while (usedNames.has(name)) name = `${row.id}-${suffix++}.ics`;
				}
				usedNames.add(name);
				// Keep a stored body's UID lines in step with the renamed resource UID, or the resource would serve the old UID.
				const body = renamedUid && object.body ? replaceBodyUid(object.body, renamedUid) : object.body;
				await db.update(davCalendarObjects).set({
					userId: toId,
					collectionId: targetCollection,
					name,
					...(renamedUid ? { uid: renamedUid, body } : {}),
					updatedAt: now,
				}).where(and(eq(davCalendarObjects.id, object.id), eq(davCalendarObjects.userId, fromId)));
			}
		}
		if (multipleReady && handoverCalendars) {
			const groups = new Map<string | null, string[]>();
			for (const row of rows) {
				const targetCalendarId = row.calendarId && handoverCalendars.has(row.calendarId) ? handoverCalendars.get(row.calendarId)! : null;
				const group = groups.get(targetCalendarId) ?? [];
				group.push(row.id);
				groups.set(targetCalendarId, group);
			}
			for (const [calendarId, groupIds] of groups) {
				await db.update(calendarEvents).set({ userId: toId, calendarId, updatedAt: now }).where(and(eq(calendarEvents.userId, fromId), inArray(calendarEvents.id, groupIds)));
			}
		} else {
			await db.update(calendarEvents).set({ userId: toId, updatedAt: now }).where(and(eq(calendarEvents.userId, fromId), inArray(calendarEvents.id, ids)));
		}
		if (rows.length < CHUNK) return;
	}
}
