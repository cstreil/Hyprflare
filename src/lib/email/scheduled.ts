import { and, eq, exists, isNotNull } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { logMessageHidden } from "@/lib/email/draft-access";
import { saveDraftOrigin } from "@/lib/email/message-flags";

/** Matches outbound messages whose send job is still waiting for its scheduled time. */
export function scheduledMessageCondition(db: ReturnType<typeof getDb>): SQL {
	return and(
		eq(messages.direction, "outbound"),
		eq(messages.status, "queued"),
		exists(
			db
				.select({ id: outboundJobs.id })
				.from(outboundJobs)
				.where(and(eq(outboundJobs.messageId, messages.id), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt))),
		),
	)!;
}

/** When a queued outbound message is scheduled to go out; null when it is not scheduled. */
export async function getScheduledTime(db: ReturnType<typeof getDb>, messageId: string): Promise<Date | null> {
	const [job] = await db
		.select({ scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.limit(1);
	return job?.scheduledAt ?? null;
}

/** Moves a still-queued scheduled send to a new time. Returns the job id so the caller can
 * wake the queue at the new time, or null when the send already left the queue. */
export async function rescheduleScheduledSend(db: ReturnType<typeof getDb>, messageId: string, scheduledAt: Date): Promise<string | null> {
	const [job] = await db
		.update(outboundJobs)
		.set({ scheduledAt, updatedAt: new Date() })
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.returning({ id: outboundJobs.id });
	return job?.id ?? null;
}

/** Cancels a scheduled send and returns the message to Drafts. Deletes only a job that is
 * still waiting: the queue consumer claims it (queued -> sending) before delivering, so a
 * send already under way is left alone. Returns false when there was nothing to cancel. */
export async function cancelScheduledSend(db: ReturnType<typeof getDb>, messageId: string): Promise<boolean> {
	const deleted = await db
		.delete(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.returning({ id: outboundJobs.id, payload: outboundJobs.payload });
	if (!deleted.length) return false;
	const [cancelled] = await db.update(messages).set({ status: "draft", privateDraft: true }).where(and(eq(messages.id, messageId), eq(messages.status, "queued")))
		.returning({ mailboxId: messages.mailboxId, threadId: messages.threadId });
	if (cancelled) {
		// Drafts are private to their author: tell the JMAP change feeds readers of a shared mailbox lose sight of it.
		await logMessageHidden(db, { id: messageId, ...cancelled });
		// The old draft's origin row went with that draft; put it back on the restored draft so sending again marks the source.
		try {
			const payload = JSON.parse(deleted[0].payload) as { origin?: { messageId?: unknown; kind?: unknown } } | null;
			const origin = payload?.origin;
			if (origin && typeof origin.messageId === "string" && (origin.kind === "reply" || origin.kind === "forward")) {
				await saveDraftOrigin(db, messageId, origin.messageId, origin.kind);
			}
		} catch (error) {
			console.error("Cancelled send origin could not be restored", error);
		}
	}
	return true;
}
