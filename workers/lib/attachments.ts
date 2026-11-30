import type { Attachment } from "postal-mime";
import type { Env } from "../types";

const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set([
	"application/pdf",
	"image/gif",
	"image/jpeg",
	"image/png",
	"image/webp",
	"text/plain",
]);

type StorageBackend = "r2" | "appwrite";
type StorageAdapter = {
	name: StorageBackend;
	put: (key: string, bytes: Uint8Array, filename: string, mimeType: string) => Promise<void>;
};

export type StoredAttachment = {
	id: string;
	filename: string;
	mimeType: string;
	mimetype?: string;
	size: number;
	content_id?: string | null;
	disposition?: string | null;
	scanStatus: "pending" | "available" | "quarantined" | "failed";
};

function toBytes(content: ArrayBuffer | string): Uint8Array {
	if (typeof content === "string") return new TextEncoder().encode(content);
	return new Uint8Array(content);
}

function appwriteConfig(env: Env) {
	if (!env.APPWRITE_ENDPOINT || !env.APPWRITE_PROJECT_ID || !env.APPWRITE_API_KEY || !env.APPWRITE_BUCKET_ID) return null;
	return {
		endpoint: env.APPWRITE_ENDPOINT.replace(/\/+$/, ""),
		projectId: env.APPWRITE_PROJECT_ID,
		apiKey: env.APPWRITE_API_KEY,
		bucketId: env.APPWRITE_BUCKET_ID,
	};
}

function getStorageAdapter(env: Env): StorageAdapter | null {
	const bucket = env.ATTACHMENTS;
	if (bucket) {
		return {
			name: "r2",
			put: async (key, bytes, _filename, mimeType) => {
				await bucket.put(key, bytes, { httpMetadata: { contentType: mimeType } });
			},
		};
	}
	const appwrite = appwriteConfig(env);
	if (appwrite) {
		return {
			name: "appwrite",
			put: async (key, bytes, filename, mimeType) => {
				const form = new FormData();
				form.append("fileId", key);
				form.append("file", new Blob([bytes.buffer as ArrayBuffer], { type: mimeType }), filename);
				const response = await fetch(`${appwrite.endpoint}/storage/buckets/${encodeURIComponent(appwrite.bucketId)}/files`, {
					method: "POST",
					headers: { "X-Appwrite-Project": appwrite.projectId, "X-Appwrite-Key": appwrite.apiKey },
					body: form,
				});
				if (!response.ok) throw new Error(`Appwrite upload failed with ${response.status}`);
			},
		};
	}
	return null;
}

export function canPreviewAttachment(mimeType: string): boolean {
	return ALLOWED_MIME_TYPES.has(mimeType);
}

export async function getAttachmentObject(env: Env, backend: StorageBackend, key: string): Promise<ReadableStream | null> {
	if (backend === "r2") return env.ATTACHMENTS?.get(key).then((object) => object?.body ?? null) ?? null;
	const appwrite = appwriteConfig(env);
	if (!appwrite) return null;
	const response = await fetch(`${appwrite.endpoint}/storage/buckets/${encodeURIComponent(appwrite.bucketId)}/files/${encodeURIComponent(key)}/download`, {
		headers: { "X-Appwrite-Project": appwrite.projectId, "X-Appwrite-Key": appwrite.apiKey },
	});
	if (!response.ok) return null;
	return response.body;
}

async function runScan(env: Env, endpoint: string, bytes: Uint8Array, mimeType: string): Promise<"available" | "quarantined"> {
	try {
		const response = await fetch(endpoint, {
			method: "POST",
			signal: AbortSignal.timeout(30_000),
			headers: { "Content-Type": mimeType, ...(env.ATTACHMENT_SCAN_TOKEN ? { Authorization: `Bearer ${env.ATTACHMENT_SCAN_TOKEN}` } : {}) },
			body: bytes.buffer as ArrayBuffer,
		});
		if (!response.ok) return "quarantined";
		const result = await response.json().catch(() => null) as { clean?: unknown } | null;
		return result?.clean === true ? "available" : "quarantined";
	} catch {
		return "quarantined";
	}
}

export async function storeAttachments(env: Env, mailboxId: string, emailId: string, attachments: Attachment[]): Promise<StoredAttachment[]> {
	const adapter = getStorageAdapter(env);
	if (!adapter) return [];
	const stored: StoredAttachment[] = [];
	for (const attachment of attachments.slice(0, 20)) {
		const bytes = toBytes(attachment.content);
		const id = crypto.randomUUID();
		const filename = (attachment.filename || "attachment").replace(/[\r\n]/g, "").slice(0, 200);
		const allowed = canPreviewAttachment(attachment.mimeType) && bytes.byteLength <= MAX_ATTACHMENT_SIZE;
		const objectKey = adapter.name === "appwrite" ? id : `${mailboxId}/${emailId}/${id}`;
		const contentId = attachment.contentId ?? null;
		const disposition = attachment.disposition ?? null;
		let scanStatus: StoredAttachment["scanStatus"] = allowed ? "pending" : "quarantined";
		const inserted = await env.DB.prepare(`
			INSERT INTO attachments (id, mailbox_id, email_id, filename, mime_type, size, r2_key,
				storage_backend, content_id, disposition, scan_status, created_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			WHERE EXISTS (
				SELECT 1 FROM emails WHERE mailbox_id = ?
				AND id BETWEEN ? AND ? || '-c9'
				AND (id = ? OR id GLOB ? || '-c[1-9]')
			)
		`).bind(id, mailboxId, emailId, filename, attachment.mimeType, bytes.byteLength, objectKey,
			allowed ? adapter.name : "none", contentId, disposition, scanStatus, new Date().toISOString(),
			mailboxId, emailId, emailId, emailId, emailId).run();
		if (inserted.meta.changes === 0) continue;

		if (allowed) {
			try {
				await adapter.put(objectKey, bytes, filename, attachment.mimeType);
				const scanEndpoint = env.ATTACHMENT_SCAN_ENDPOINT;
				scanStatus = scanEndpoint ? await runScan(env, scanEndpoint, bytes, attachment.mimeType) : "available";
			} catch (error) {
				console.error("Attachment upload failed:", error);
				scanStatus = "failed";
			}
			const updated = await env.DB.prepare("UPDATE attachments SET scan_status = ? WHERE id = ? AND scan_status = 'pending'")
				.bind(scanStatus, id).run();
			if (updated.meta.changes === 0) continue;
		}
		stored.push({ id, filename, mimeType: attachment.mimeType, size: bytes.byteLength, content_id: contentId, disposition, scanStatus });
	}
	return stored;
}

// Inbound filing rules copy a message into other folders with a -cN suffix.
// Those copies share the original attachment objects in the same mailbox.
export const attachmentSourceEmailId = (emailId: string) => emailId.replace(/-c[1-9]$/, "");

export async function listAttachmentsByEmail(env: Env, emailIds: string[]): Promise<Map<string, StoredAttachment[]>> {
	const byEmail = new Map<string, StoredAttachment[]>();
	if (emailIds.length === 0) return byEmail;
	const result = await env.DB.prepare(`
		SELECT e.id AS email_id, a.id, a.filename, a.mime_type, a.size, a.content_id, a.disposition, a.scan_status
		FROM json_each(?) AS requested
		JOIN emails e ON e.id = requested.value
		JOIN attachments a ON a.mailbox_id = e.mailbox_id
			AND a.email_id = CASE WHEN e.id GLOB '*-c[1-9]' THEN substr(e.id, 1, length(e.id) - 3) ELSE e.id END
		ORDER BY a.created_at, a.id
	`).bind(JSON.stringify(emailIds)).all<{
		email_id: string; id: string; filename: string; mime_type: string; size: number;
		content_id: string | null; disposition: string | null; scan_status: StoredAttachment["scanStatus"];
	}>();
	for (const row of result.results) {
		const files = byEmail.get(row.email_id) ?? [];
		files.push({ id: row.id, filename: row.filename, mimeType: row.mime_type, mimetype: row.mime_type, size: row.size, content_id: row.content_id, disposition: row.disposition, scanStatus: row.scan_status });
		byEmail.set(row.email_id, files);
	}
	return byEmail;
}

export async function processAttachmentDeletions(env: Env): Promise<void> {
	const bucket = env.ATTACHMENTS;
	if (!bucket) return;
	// A Worker can stop between the object write and the status update.
	await env.DB.batch([
		env.DB.prepare(`INSERT OR IGNORE INTO r2_attachment_deletions (object_key, delete_after)
			SELECT r2_key, datetime('now') FROM attachments
			WHERE storage_backend = 'r2' AND scan_status = 'pending'
			AND datetime(created_at) <= datetime('now', '-15 minutes')`),
		env.DB.prepare(`UPDATE attachments SET scan_status = 'failed'
			WHERE storage_backend = 'r2' AND scan_status = 'pending'
			AND datetime(created_at) <= datetime('now', '-15 minutes')`),
	]);
	const due = await env.DB.prepare(`
		SELECT object_key FROM r2_attachment_deletions
		WHERE delete_after <= datetime('now')
		ORDER BY delete_after LIMIT 100
	`).all<{ object_key: string }>();
	const keys = due.results.map((row) => row.object_key);
	if (keys.length === 0) return;
	await bucket.delete(keys);
	await env.DB.prepare("DELETE FROM r2_attachment_deletions WHERE object_key IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify(keys)).run();
}
