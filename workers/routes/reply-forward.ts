// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { replySubject } from "../../shared/email-subject";
import type { Context } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { eq, and, asc } from "drizzle-orm";
import * as schema from "../db/schema";
import type { MailboxContext } from "../lib/mailbox";
import { ensureDbInitialized } from "../db/init";
import { Folders } from "../../shared/folders";
import { sendSmtpEmail } from "../lib/smtp";
import { recordAuditEvent } from "../lib/audit";
import { listAttachmentsByEmail } from "../lib/attachments";
import { DraftAttachmentError, prepareDraftAttachments } from "../lib/draft-attachments";
import { MAX_COMPOSE_FILES } from "../../shared/attachment-limits";

type AppContext = Context<MailboxContext>;

const DEFAULT_FROM_NAME = "Durga Sai Gundubogula";

function parseRecipientString(rec: unknown): string {
	if (!rec) return "";
	if (typeof rec === "string") return rec;
	if (typeof rec === "object" && rec !== null && "email" in rec) {
		return (rec as { email: string }).email;
	}
	if (Array.isArray(rec)) {
		return rec
			.map((item) => (typeof item === "string" ? item : item?.email || ""))
			.filter(Boolean)
			.join(", ");
	}
	return String(rec);
}

async function getFormattedFrom(
	db: ReturnType<typeof drizzle<typeof schema>>,
	mailboxId: string,
	reqFrom: unknown,
): Promise<string> {
	if (typeof reqFrom === "object" && reqFrom !== null && "name" in reqFrom && (reqFrom as any).name) {
		return `${(reqFrom as any).name} <${mailboxId}>`;
	}

	const mailboxRows = await db
		.select()
		.from(schema.mailboxes)
		.where(eq(schema.mailboxes.id, mailboxId.toLowerCase()))
		.limit(1);

	if (mailboxRows.length > 0) {
		const mRecord = mailboxRows[0];
		let mSettings: Record<string, any> = {};
		if (mRecord.settings) {
			try {
				mSettings = JSON.parse(mRecord.settings);
			} catch {}
		}
		const name = mSettings.fromName || mRecord.name || DEFAULT_FROM_NAME;
		return `${name} <${mailboxId}>`;
	}

	return `${DEFAULT_FROM_NAME} <${mailboxId}>`;
}

export async function handleSendEmail(c: AppContext) {
	const mailboxId = (c.req.param("mailboxId") ?? "").toLowerCase();
	const body = await c.req.json().catch(() => ({}));
	const { to, cc, bcc, subject, html, text, from } = body;

	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });

	const fromFormatted = await getFormattedFrom(db, mailboxId, from);
	const recipientStr = parseRecipientString(to);
	const ccStr = parseRecipientString(cc);
	const bccStr = parseRecipientString(bcc);
	const messageId = crypto.randomUUID();

	let smtpStatus: { messageId?: string; warning?: string } = {};

	if (c.env.SMTP_USER && c.env.SMTP_PASS) {
		try {
			const res = await sendSmtpEmail({
				host: c.env.SMTP_HOST,
				port: c.env.SMTP_PORT,
				user: c.env.SMTP_USER,
				pass: c.env.SMTP_PASS,
				from: fromFormatted,
				to: recipientStr,
				cc: ccStr || undefined,
				bcc: bccStr || undefined,
				replyTo: mailboxId,
				subject: subject || "(no subject)",
				html: html || undefined,
				text: text || undefined,
			});
			smtpStatus.messageId = res.messageId;
			console.log(`Successfully sent email via SMTP to ${recipientStr}: ${res.messageId}`);
		} catch (err) {
			console.error("Failed to send email via SMTP:", (err as Error).message);
			smtpStatus.warning = `SMTP sending failed: ${(err as Error).message}`;
		}
	} else {
		smtpStatus.warning = "SMTP credentials (SMTP_USER/SMTP_PASS) not configured. Saved in D1 only.";
	}

	await db.insert(schema.emails).values({
		id: messageId,
		mailbox_id: mailboxId,
		folder_id: Folders.SENT,
		subject: subject || "(no subject)",
		sender: fromFormatted,
		recipient: recipientStr,
		cc: ccStr || null,
		bcc: bccStr || null,
		date: new Date().toISOString(),
		body: html || text || "",
		read: 1,
		starred: 0,
		thread_id: messageId,
		message_id: smtpStatus.messageId || messageId,
	});

	return c.json({ id: messageId, status: smtpStatus.messageId ? "sent" : "saved_in_d1", ...smtpStatus }, 201);
}

export async function handleReplyEmail(c: AppContext) {
	const mailboxId = (c.req.param("mailboxId") ?? "").toLowerCase();
	const originalEmailId = c.req.param("id") ?? "";
	const body = await c.req.json().catch(() => ({}));
	const { to, cc, bcc, subject, html, text, from } = body;

	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });

	const fromFormatted = await getFormattedFrom(db, mailboxId, from);

	const origRows = await db
		.select()
		.from(schema.emails)
		.where(
			and(
				eq(schema.emails.id, originalEmailId),
				eq(schema.emails.mailbox_id, mailboxId),
			),
		)
		.limit(1);

	const origEmail = origRows[0];
	const inReplyTo = origEmail?.message_id || origEmail?.id || originalEmailId;
	const threadId = origEmail?.thread_id || origEmail?.id || crypto.randomUUID();

	let references: string[] = [];
	if (origEmail?.email_references) {
		try {
			references = JSON.parse(origEmail.email_references);
		} catch {}
	}
	if (inReplyTo && !references.includes(inReplyTo)) {
		references.push(inReplyTo);
	}

	const recipientStr = parseRecipientString(to) || origEmail?.sender || "";
	const ccStr = parseRecipientString(cc);
	const bccStr = parseRecipientString(bcc);
	const messageId = crypto.randomUUID();

	const headers: Record<string, string> = {};
	if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
	if (references.length > 0) headers["References"] = references.map((r) => `<${r}>`).join(" ");

	let smtpStatus: { messageId?: string; warning?: string } = {};

	if (c.env.SMTP_USER && c.env.SMTP_PASS) {
		try {
			const res = await sendSmtpEmail({
				host: c.env.SMTP_HOST,
				port: c.env.SMTP_PORT,
				user: c.env.SMTP_USER,
				pass: c.env.SMTP_PASS,
				from: fromFormatted,
				to: recipientStr,
				cc: ccStr || undefined,
				bcc: bccStr || undefined,
				replyTo: mailboxId,
				subject: subject || replySubject(origEmail?.subject),
				html: html || undefined,
				text: text || undefined,
				headers,
			});
			smtpStatus.messageId = res.messageId;
			console.log(`Successfully sent reply email via SMTP to ${recipientStr}: ${res.messageId}`);
		} catch (err) {
			console.error("Failed to send reply email via SMTP:", (err as Error).message);
			smtpStatus.warning = `SMTP sending failed: ${(err as Error).message}`;
		}
	} else {
		smtpStatus.warning = "SMTP credentials (SMTP_USER/SMTP_PASS) not configured. Saved in D1 only.";
	}

	await db.insert(schema.emails).values({
		id: messageId,
		mailbox_id: mailboxId,
		folder_id: Folders.SENT,
		subject: subject || replySubject(origEmail?.subject),
		sender: fromFormatted,
		recipient: recipientStr,
		cc: ccStr || null,
		bcc: bccStr || null,
		date: new Date().toISOString(),
		body: html || text || "",
		read: 1,
		starred: 0,
		in_reply_to: inReplyTo,
		thread_id: threadId,
		email_references: JSON.stringify(references),
		message_id: smtpStatus.messageId || messageId,
	});

	return c.json({ id: messageId, status: smtpStatus.messageId ? "sent" : "saved_in_d1", ...smtpStatus }, 201);
}

export async function handleForwardEmail(c: AppContext) {
	const mailboxId = (c.req.param("mailboxId") ?? "").toLowerCase();
	const originalEmailId = c.req.param("id") ?? "";
	const body = await c.req.json().catch(() => ({}));
	const { to, cc, bcc, subject, html, text, from } = body;

	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });

	const fromFormatted = typeof from === "string" ? from : (typeof from === "object" && from !== null && "email" in from ? (from as any).email : mailboxId);


	const origRows = await db
		.select()
		.from(schema.emails)
		.where(
			and(
				eq(schema.emails.id, originalEmailId),
				eq(schema.emails.mailbox_id, mailboxId),
			),
		)
		.limit(1);

	const origEmail = origRows[0];
	const recipientStr = parseRecipientString(to);
	const ccStr = parseRecipientString(cc);
	const bccStr = parseRecipientString(bcc);
	const messageId = crypto.randomUUID();

	let smtpStatus: { messageId?: string; warning?: string } = {};

	if (c.env.SMTP_USER && c.env.SMTP_PASS) {
		try {
			const res = await sendSmtpEmail({
				host: c.env.SMTP_HOST,
				port: c.env.SMTP_PORT,
				user: c.env.SMTP_USER,
				pass: c.env.SMTP_PASS,
				from: fromFormatted,
				to: recipientStr,
				cc: ccStr || undefined,
				bcc: bccStr || undefined,
				replyTo: mailboxId,
				subject: subject || `Fwd: ${origEmail?.subject || ""}`,
				html: html || undefined,
				text: text || undefined,
			});
			smtpStatus.messageId = res.messageId;
			console.log(`Successfully forwarded email via SMTP to ${recipientStr}: ${res.messageId}`);
		} catch (err) {
			console.error("Failed to forward email via SMTP:", (err as Error).message);
			smtpStatus.warning = `SMTP forwarding failed: ${(err as Error).message}`;
		}
	} else {
		smtpStatus.warning = "SMTP credentials (SMTP_USER/SMTP_PASS) not configured. Saved in D1 only.";
	}

	await db.insert(schema.emails).values({
		id: messageId,
		mailbox_id: mailboxId,
		folder_id: Folders.SENT,
		subject: subject || `Fwd: ${origEmail?.subject || ""}`,
		sender: fromFormatted,
		recipient: recipientStr,
		cc: ccStr || null,
		bcc: bccStr || null,
		date: new Date().toISOString(),
		body: html || text || "",
		read: 1,
		starred: 0,
		thread_id: messageId,
		message_id: smtpStatus.messageId || messageId,
	});

	return c.json({ id: messageId, status: smtpStatus.messageId ? "sent" : "saved_in_d1", ...smtpStatus }, 201);
}

export async function handleSaveDraft(c: AppContext) {
	const mailboxId = c.get("mailboxId");
	if (mailboxId === "all") return c.json({ error: "Choose a concrete mailbox" }, 400);
	const multipart = c.req.header("Content-Type")?.toLowerCase().startsWith("multipart/form-data");
	let files: File[] = [];
	let data: Record<string, unknown>;
	try {
		const form = multipart ? await c.req.formData() : null;
		const payload = form ? JSON.parse(String(form.get("draft"))) : await c.req.json();
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid draft");
		data = payload;
		const parts = form?.getAll("files") ?? [];
		if (parts.some((part) => !(part instanceof File))) throw new Error("Invalid file");
		files = parts as File[];
	} catch {
		return c.json({ error: "Invalid draft or attachments" }, 400);
	}
	const { draft_id, to, cc, bcc, subject, body, from, in_reply_to, thread_id, retained_attachment_ids } = data;
	for (const value of [draft_id, subject, body, in_reply_to, thread_id]) {
		if (value != null && typeof value !== "string") return c.json({ error: "Invalid draft fields" }, 400);
	}
	if (typeof draft_id === "string" && (draft_id.length > 200 || /[\x00-\x1f]/.test(draft_id))) {
		return c.json({ error: "Invalid draft ID" }, 400);
	}
	if (retained_attachment_ids !== undefined && (!Array.isArray(retained_attachment_ids)
		|| retained_attachment_ids.length > MAX_COMPOSE_FILES
		|| retained_attachment_ids.some((id) => typeof id !== "string" || id.length > 200))) {
		return c.json({ error: "Invalid saved attachment IDs" }, 400);
	}
	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });
	const targetDraftId = typeof draft_id === "string" && draft_id ? draft_id : crypto.randomUUID();
	const [existing] = await db.select().from(schema.emails)
		.where(and(eq(schema.emails.id, targetDraftId), eq(schema.emails.mailbox_id, mailboxId))).limit(1);
	if (existing && (existing.folder_id !== Folders.DRAFT || ["sending", "sent"].includes(existing.draft_status ?? ""))) {
		return c.json({ error: "This message cannot be edited as a draft" }, 409);
	}
	// The date is the edit revision. The SQL batch publishes files and message together.
	const date = new Date(Math.max(Date.now(), (Date.parse(existing?.date ?? "") || 0) + 1)).toISOString();
	const guard = existing
		? {
			sql: "EXISTS (SELECT 1 FROM emails WHERE id = ? AND mailbox_id = ? AND folder_id = ? AND date IS ? AND draft_status IS ?)",
			args: [targetDraftId, mailboxId, Folders.DRAFT, existing.date, existing.draft_status],
		}
		: {
			sql: "NOT EXISTS (SELECT 1 FROM emails WHERE id = ?)",
			args: [targetDraftId],
		};
	const fields = [
		parseRecipientString(to), parseRecipientString(cc) || null, parseRecipientString(bcc) || null,
		subject ?? "", body ?? "", date,
		in_reply_to === undefined ? existing?.in_reply_to ?? null : in_reply_to,
		thread_id || existing?.thread_id || targetDraftId,
	];
	const sender = from ? await getFormattedFrom(db, mailboxId, from) : existing?.sender || mailboxId;
	const save = existing
		? c.env.DB.prepare(`UPDATE emails SET recipient = ?, cc = ?, bcc = ?, subject = ?, body = ?, date = ?,
			in_reply_to = ?, thread_id = ?, sender = ?, draft_status = 'needs_review', approved_at = NULL,
			scheduled_at = NULL, last_send_error = NULL, idempotency_key = NULL
			WHERE id = ? AND ${guard.sql}`).bind(...fields, sender, targetDraftId, ...guard.args)
		: c.env.DB.prepare(`INSERT INTO emails (recipient, cc, bcc, subject, body, date, in_reply_to, thread_id,
			sender, id, mailbox_id, folder_id, read, starred, draft_status, send_attempts)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'needs_review', 0 WHERE ${guard.sql}`)
			.bind(...fields, sender, targetDraftId, mailboxId, Folders.DRAFT, ...guard.args);
	let attachmentChanges: D1PreparedStatement[] = [];
	try {
		if (multipart || retained_attachment_ids !== undefined) {
			attachmentChanges = await prepareDraftAttachments(c.env, mailboxId, targetDraftId,
				[...new Set(retained_attachment_ids as string[] | undefined)], files, guard);
		}
	} catch (error) {
		if (error instanceof DraftAttachmentError) return c.json({ error: error.message }, error.status);
		throw error;
	}
	const results = await c.env.DB.batch([...attachmentChanges, save]);
	if (!results.at(-1)?.meta.changes) return c.json({ error: "The draft changed. Reopen it and try again." }, 409);
	await recordAuditEvent(c.env.DB, { actorId: "admin", action: "draft.saved", mailboxId, targetType: "email", targetId: targetDraftId, metadata: { status: "needs_review" } });
	const attachments = await listAttachmentsByEmail(c.env, [targetDraftId]);
	return c.json({ draft_id: targetDraftId, revision: date, attachments: attachments.get(targetDraftId) ?? [] }, 201);
}

export async function handleGetThread(c: AppContext) {
	const mailboxId = (c.req.param("mailboxId") ?? "").toLowerCase();
	const threadId = c.req.param("threadId") ?? "";

	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });

	const whereCond =
		mailboxId === "all"
			? eq(schema.emails.thread_id, threadId)
			: and(
					eq(schema.emails.mailbox_id, mailboxId),
					eq(schema.emails.thread_id, threadId),
				);

	const rows = await db
		.select()
		.from(schema.emails)
		.where(whereCond)
		.orderBy(asc(schema.emails.date));
	const attachments = await listAttachmentsByEmail(c.env, rows.map((email) => email.id));

	return c.json(
		rows.map((e) => ({
			...e,
			read: Boolean(e.read),
			starred: Boolean(e.starred),
			attachments: attachments.get(e.id) ?? [],
		})),
	);
}

export async function handleMarkThreadRead(c: AppContext) {
	const mailboxId = (c.req.param("mailboxId") ?? "").toLowerCase();
	const threadId = c.req.param("threadId") ?? "";

	await ensureDbInitialized(c.env.DB);
	const db = drizzle(c.env.DB, { schema });

	const whereCond =
		mailboxId === "all"
			? eq(schema.emails.thread_id, threadId)
			: and(
					eq(schema.emails.mailbox_id, mailboxId),
					eq(schema.emails.thread_id, threadId),
				);

	await db
		.update(schema.emails)
		.set({ read: 1 })
		.where(whereCond);

	return c.json({ status: "ok" });
}
