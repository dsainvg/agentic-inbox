import { and, eq, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import { sendSmtpEmail, SmtpDeliveryUncertainError } from "./smtp";
import { recordAuditEvent } from "./audit";
import { ensureDbInitialized } from "../db/init";
import { loadDraftAttachments, DraftAttachmentError } from "./draft-attachments";
import { buildReferencesChain, buildThreadingHeaders } from "./email-helpers";
import type { Env } from "../types";

export async function sendApprovedDraft(env: Env, mailboxId: string, draftId: string, idempotencyKey: string) {
	if (!idempotencyKey || idempotencyKey.length > 200) throw new Error("A valid idempotency key is required");
	const db = drizzle(env.DB, { schema });
	const draftIdentity = and(eq(schema.emails.id, draftId), eq(schema.emails.mailbox_id, mailboxId));
	const [draft] = await db.select().from(schema.emails).where(draftIdentity).limit(1);
	if (draft?.draft_status === "sent" && draft.idempotency_key === idempotencyKey) {
		return { status: "sent", draftId, sentId: draft.folder_id === Folders.SENT ? draftId : undefined };
	}
	if (!draft || draft.folder_id !== Folders.DRAFT) throw new Error("Draft not found");
	if (draft.draft_status !== "approved" && draft.draft_status !== "scheduled") throw new Error("Draft must be approved before sending");
	if (!draft.recipient) throw new Error("Draft has no recipient");
	// Claim before reading the attachment set or making a network request.
	const claimed = await db.update(schema.emails).set({
		draft_status: "sending",
		send_attempts: sql`${schema.emails.send_attempts} + 1`,
		idempotency_key: idempotencyKey,
	}).where(and(
		draftIdentity, eq(schema.emails.folder_id, Folders.DRAFT),
		eq(schema.emails.draft_status, draft.draft_status), sql`${schema.emails.date} IS ${draft.date}`,
	)).returning({ id: schema.emails.id });
	if (claimed.length === 0) throw new Error("The draft changed before sending");
	const inFlight = and(draftIdentity, eq(schema.emails.draft_status, "sending"), eq(schema.emails.idempotency_key, idempotencyKey));
	let result: Awaited<ReturnType<typeof sendSmtpEmail>>;
	let reply: ReturnType<typeof buildReferencesChain> | undefined;
	try {
		const attachments = await loadDraftAttachments(env, mailboxId, draftId);
		if (draft.in_reply_to) {
			const original = schema.emails;
			const [parent] = await db.select({ id: original.id, message_id: original.message_id,
				email_references: original.email_references, thread_id: original.thread_id })
				.from(original).where(and(eq(original.mailbox_id, mailboxId),
					or(eq(original.id, draft.in_reply_to), eq(original.message_id, draft.in_reply_to)))).limit(1);
			if (parent) reply = buildReferencesChain(parent);
		}
		result = await sendSmtpEmail({
			host: env.SMTP_HOST,
			port: env.SMTP_PORT,
			user: env.SMTP_USER,
			pass: env.SMTP_PASS,
			from: draft.sender || mailboxId,
			to: draft.recipient,
			cc: draft.cc || undefined,
			bcc: draft.bcc || undefined,
			subject: draft.subject || "",
			html: draft.body || "",
			replyTo: mailboxId,
			attachments,
			headers: {
				"X-Agentic-Inbox-Draft": draftId,
				...(reply ? buildThreadingHeaders(reply.originalMsgId, reply.references) : {}),
			},
		});
	} catch (error) {
		if (error instanceof SmtpDeliveryUncertainError) {
			await db.update(schema.emails).set({ last_send_error: error.message }).where(inFlight);
			throw error;
		}
		const lastError = error instanceof DraftAttachmentError ? error.message : "SMTP delivery failed";
		await db.update(schema.emails).set({ draft_status: "failed", last_send_error: lastError }).where(inFlight);
		await recordAuditEvent(env.DB, { actorId: "admin", action: "draft.sent", mailboxId, targetType: "email", targetId: draftId, result: "failure", metadata: { status: "failed" } });
		throw error;
	}
	// SMTP accepted the message. Keep the same row and object references when moving it to Sent.
	const sentAt = new Date().toISOString();
	const sent = await db.update(schema.emails).set({
		folder_id: Folders.SENT,
		date: sentAt,
		in_reply_to: reply?.originalMsgId ?? draft.in_reply_to,
		email_references: reply ? JSON.stringify(reply.references) : draft.email_references,
		thread_id: reply?.threadId ?? draft.thread_id ?? draftId,
		message_id: result.messageId,
		raw_headers: JSON.stringify({ draftId, idempotencyKey }),
		draft_status: "sent",
		sent_at: sentAt,
		scheduled_at: null,
		last_send_error: null,
	}).where(inFlight).returning({ id: schema.emails.id });
	if (sent.length === 0) throw new Error("SMTP accepted the message but the Sent record could not be updated");
	await recordAuditEvent(env.DB, { actorId: "admin", action: "draft.sent", mailboxId, targetType: "email", targetId: draftId, metadata: { status: "sent" } });
	return { status: "sent", draftId, sentId: draftId, messageId: result.messageId };
}

export async function processScheduledDrafts(env: Env): Promise<void> {
	await ensureDbInitialized(env.DB);
	const rows = await env.DB.prepare("SELECT id, mailbox_id FROM emails WHERE folder_id = 'draft' AND draft_status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT 50").bind(new Date().toISOString()).all<{ id: string; mailbox_id: string }>();
	for (const row of rows.results) {
		try {
			await sendApprovedDraft(env, row.mailbox_id, row.id, `scheduled:${row.id}`);
		} catch (error) {
			console.error("Scheduled draft send failed", { mailboxId: row.mailbox_id, draftId: row.id, message: error instanceof Error ? error.message : String(error) });
		}
	}
}
