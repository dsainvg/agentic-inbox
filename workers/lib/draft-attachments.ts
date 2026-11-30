import { composeAttachmentError } from "../../shared/attachment-limits";
import type { Env } from "../types";
import { getAttachmentObject, scanAttachment } from "./attachments";
import type { SmtpAttachment } from "./smtp-message";

export class DraftAttachmentError extends Error {
	constructor(message: string, readonly status: 400 | 409 | 422 | 503) {
		super(message);
	}
}

type AttachmentRecord = {
	id: string;
	filename: string;
	mime_type: string;
	size: number;
	r2_key: string;
	storage_backend: "r2" | "appwrite" | "none";
	scan_status: string;
};

async function readDraftAttachments(env: Env, mailboxId: string, draftId: string) {
	const rows = await env.DB.prepare(`
		SELECT id, filename, mime_type, size, r2_key, storage_backend, scan_status FROM attachments
		WHERE mailbox_id = ? AND email_id = ? ORDER BY created_at, id
	`).bind(mailboxId, draftId).all<AttachmentRecord>();
	return rows.results;
}

export async function loadDraftAttachments(env: Env, mailboxId: string, draftId: string): Promise<SmtpAttachment[]> {
	const rows = await readDraftAttachments(env, mailboxId, draftId);
	const error = composeAttachmentError(rows);
	if (error) throw new DraftAttachmentError(error, 422);
	const attachments: SmtpAttachment[] = [];
	for (const row of rows) {
		if (row.scan_status !== "available" || row.storage_backend === "none") {
			throw new DraftAttachmentError(`The attachment "${row.filename}" is unavailable. Remove it or attach it again.`, 409);
		}
		const object = await getAttachmentObject(env, row.storage_backend, row.r2_key);
		if (!object) throw new DraftAttachmentError(`The attachment "${row.filename}" is missing. Attach it again.`, 409);
		const bytes = await new Response(object).arrayBuffer();
		if (bytes.byteLength !== row.size) throw new DraftAttachmentError(`The attachment "${row.filename}" could not be read completely.`, 409);
		attachments.push({ filename: row.filename, mimeType: row.mime_type, bytes });
	}
	return attachments;
}

export async function prepareDraftAttachments(
	env: Env,
	mailboxId: string,
	draftId: string,
	retainedIds: string[],
	files: File[],
	draftGuard: { sql: string; args: (string | null)[] },
): Promise<D1PreparedStatement[]> {
	const existing = await readDraftAttachments(env, mailboxId, draftId);
	const retained = existing.filter((file) => retainedIds.includes(file.id));
	if (retained.length !== retainedIds.length) {
		throw new DraftAttachmentError("The saved attachments changed. Reopen the draft and try again.", 409);
	}
	const error = composeAttachmentError([...retained, ...files]);
	if (error) throw new DraftAttachmentError(error, 422);

	const retainedJson = JSON.stringify(retainedIds);
	const statements = [
		env.DB.prepare(`DELETE FROM attachments WHERE mailbox_id = ? AND email_id = ?
			AND id NOT IN (SELECT value FROM json_each(?)) AND (${draftGuard.sql})`)
			.bind(mailboxId, draftId, retainedJson, ...draftGuard.args),
	];
	if (files.length === 0) return statements;
	const bucket = env.ATTACHMENTS;
	if (!bucket) throw new DraftAttachmentError("Attachment storage is unavailable.", 503);

	const newKeys: string[] = [];
	for (const file of files) {
		const id = crypto.randomUUID();
		const key = `${mailboxId}/${draftId}/${id}`;
		const filename = file.name.replace(/[\x00-\x1f\x7f/\\]/g, "_").trim().slice(0, 200) || "attachment";
		const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.type)
			? file.type.toLowerCase()
			: "application/octet-stream";
		const bytes = await file.arrayBuffer();
		if (await scanAttachment(env, bytes, mimeType) !== "available") {
			throw new DraftAttachmentError(`The attachment "${filename}" did not pass the file scan.`, 422);
		}
		// The cron removes staged objects if a request stops before the SQL commit.
		await env.DB.prepare(`INSERT INTO r2_attachment_deletions (object_key, delete_after)
			VALUES (?, datetime('now', '+15 minutes'))`).bind(key).run();
		try {
			await bucket.put(key, bytes, { httpMetadata: { contentType: mimeType } });
		} catch (error) {
			console.error("Draft attachment upload failed", error);
			throw new DraftAttachmentError(`Could not upload "${filename}". Try again.`, 503);
		}
		newKeys.push(key);
		statements.push(env.DB.prepare(`
			INSERT INTO attachments (id, mailbox_id, email_id, filename, mime_type, size, r2_key,
				storage_backend, disposition, scan_status, created_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, 'r2', 'attachment', 'available', ?
			WHERE ${draftGuard.sql}
		`).bind(id, mailboxId, draftId, filename, mimeType, file.size, key, new Date().toISOString(), ...draftGuard.args));
	}
	statements.push(env.DB.prepare(`DELETE FROM r2_attachment_deletions
		WHERE object_key IN (SELECT value FROM json_each(?))
		AND EXISTS (SELECT 1 FROM attachments WHERE r2_key = object_key)`).bind(JSON.stringify(newKeys)));
	return statements;
}
