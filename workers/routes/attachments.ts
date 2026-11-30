import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { recordAuditEvent } from "../lib/audit";
import { attachmentSourceEmailId, canPreviewAttachment, getAttachmentObject } from "../lib/attachments";
import { ensureDbInitialized } from "../db/init";
import type { MailboxContext } from "../lib/mailbox";
import { verifySessionToken } from "../lib/session";
import type { Env } from "../types";

type AttachmentEnv = { Bindings: Env };
export const attachmentsApi = new Hono<AttachmentEnv>();
export const mailboxAttachmentsApi = new Hono<MailboxContext>();

type AttachmentRow = {
	r2_key: string;
	storage_backend: string;
	filename: string;
	mime_type: string;
	scan_status: string;
};

async function requireOwner(c: Context<AttachmentEnv>, ownerOnly = false) {
	const cookie = getCookie(c, "session");
	if (!cookie) return c.json({ error: "Unauthorized" }, 401);
	try {
		const payload = await verifySessionToken(cookie, c.env);
		if (payload.id !== "admin" || (ownerOnly && payload.role !== "owner")) return c.json({ error: "Owner session required" }, 403);
	} catch {
		return c.json({ error: "Unauthorized" }, 401);
	}
	return null;
}

async function serveAttachment(env: Env, row: AttachmentRow | null) {
	if (!row || row.scan_status !== "available" || (row.storage_backend !== "r2" && row.storage_backend !== "appwrite")) {
		return Response.json({ error: "Attachment not found" }, { status: 404 });
	}
	const object = await getAttachmentObject(env, row.storage_backend, row.r2_key);
	if (!object) return Response.json({ error: "Attachment not found" }, { status: 404 });
	const inline = canPreviewAttachment(row.mime_type);
	const filename = row.filename.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
	const asciiName = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
	const encodedName = encodeURIComponent(filename).replace(/['()*]/g, (character) =>
		`%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
	return new Response(object, {
		headers: {
			"Cache-Control": "private, no-store",
			"Content-Type": inline ? row.mime_type : "application/octet-stream",
			"Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
			"X-Content-Type-Options": "nosniff",
		},
	});
}

// The parent app authenticates the session and applies the mailbox grant check.
mailboxAttachmentsApi.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId", async (c) => {
	if (!c.get("userId")) return c.json({ error: "Unauthorized" }, 401);
	const emailId = c.req.param("emailId");
	const mailboxId = c.get("mailboxId");
	const row = await c.env.DB.prepare(`
		SELECT r2_key, storage_backend, filename, mime_type, scan_status
		FROM attachments
		WHERE id = ? AND mailbox_id = ? AND email_id = ?
		AND EXISTS (SELECT 1 FROM emails WHERE id = ? AND mailbox_id = attachments.mailbox_id)
	`).bind(c.req.param("attachmentId"), mailboxId, attachmentSourceEmailId(emailId), emailId).first<AttachmentRow>();
	return serveAttachment(c.env, row);
});

attachmentsApi.post("/api/v1/attachments/:attachmentId/release", async (c) => {
	const denied = await requireOwner(c, true);
	if (denied) return denied;
	const id = c.req.param("attachmentId")!;
	await ensureDbInitialized(c.env.DB);
	const row = await c.env.DB.prepare("SELECT scan_status, storage_backend FROM attachments WHERE id = ?")
		.bind(id).first<Pick<AttachmentRow, "scan_status" | "storage_backend">>();
	if (!row) return c.json({ error: "Attachment not found" }, 404);
	if (row.scan_status === "quarantined" && row.storage_backend !== "none") {
		await c.env.DB.prepare("UPDATE attachments SET scan_status = 'available' WHERE id = ? AND scan_status = 'quarantined'").bind(id).run();
		await recordAuditEvent(c.env.DB, { actorId: "admin", action: "attachment.release", targetType: "attachment", targetId: id, metadata: { status: "released" } });
	} else if (row.scan_status !== "available") {
		return c.json({ error: "Attachment is unavailable for release" }, 409);
	}
	return c.json({ id, status: "available" });
});

attachmentsApi.get("/api/v1/attachments/:attachmentId", async (c) => {
	const denied = await requireOwner(c);
	if (denied) return denied;
	await ensureDbInitialized(c.env.DB);
	const row = await c.env.DB.prepare("SELECT r2_key, storage_backend, filename, mime_type, scan_status FROM attachments WHERE id = ?")
		.bind(c.req.param("attachmentId")).first<AttachmentRow>();
	return serveAttachment(c.env, row);
});
