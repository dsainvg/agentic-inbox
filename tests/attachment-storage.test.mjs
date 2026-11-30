import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { SignJWT } from "jose";
import PostalMime from "postal-mime";
import { fileURLToPath } from "node:url";

async function loadModule() {
	const result = await build({
		absWorkingDir: process.cwd(),
		entryPoints: ["workers/lib/attachments.ts"],
		bundle: true,
		write: false,
		format: "esm",
		platform: "node",
		target: "es2022",
	});
	return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

function fakeDb() {
	const statements = [];
	return {
		statements,
		prepare(sql) {
			return {
				bind(...args) {
					statements.push({ sql, args });
					return { run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }), first: async () => null };
				},
			};
		},
	};
}

test("uses Appwrite Storage when R2 is not bound", async () => {
	const { storeAttachments } = await loadModule();
	const previousFetch = globalThis.fetch;
	let request;
	globalThis.fetch = async (input, init) => {
		request = { input: String(input), init };
		return new Response(null, { status: 201 });
	};
	const db = fakeDb();
	try {
		const result = await storeAttachments({
			DB: db,
			APPWRITE_ENDPOINT: "https://appwrite.example/v1/",
			APPWRITE_PROJECT_ID: "project",
			APPWRITE_API_KEY: "server-key",
			APPWRITE_BUCKET_ID: "bucket",
		}, "a@example.com", "email-1", [{ filename: "note.txt", mimeType: "text/plain", content: new TextEncoder().encode("hello").buffer }]);
		assert.equal(result.length, 1);
		assert.equal(result[0].scanStatus, "available");
		assert.equal(request.input, "https://appwrite.example/v1/storage/buckets/bucket/files");
		assert.equal(request.init.headers["X-Appwrite-Project"], "project");
		assert.equal(request.init.headers["X-Appwrite-Key"], "server-key");
		assert.equal(request.init.body.get("fileId"), result[0].id);
	} finally {
		globalThis.fetch = previousFetch;
	}
});

test("keeps mail storage usable when no attachment backend is configured", async () => {
	const { storeAttachments } = await loadModule();
	const result = await storeAttachments({ DB: fakeDb() }, "a@example.com", "email-1", [{ filename: "note.txt", mimeType: "text/plain", content: new TextEncoder().encode("hello").buffer }]);
	assert.deepEqual(result, []);
});

async function mailboxWorker(t) {
	const bundle = await build({
		stdin: {
			resolveDir: process.cwd(),
			contents: `
				import worker from "./workers/app";
				import { ensureDbInitialized } from "./workers/db/init";
				import { capturedMessages } from "./tests/smtp-socket-fixture";
				export default {
					async fetch(request, env, ctx) {
						const path = new URL(request.url).pathname;
						if (path === "/__test/smtp") return Response.json(capturedMessages);
						if (path === "/__test/init") {
							await ensureDbInitialized(env.DB);
							return new Response(null, { status: 204 });
						}
						if (path === "/__test/receive") {
							await worker.email({ to: "a@example.com", raw: request.body }, env, ctx);
							return new Response(null, { status: 204 });
						}
						if (path === "/__test/cron") {
							const tasks = [];
							await worker.scheduled({}, env, { waitUntil: (task) => tasks.push(task) });
							await Promise.all(tasks);
							return new Response(null, { status: 204 });
						}
						return worker.fetch(request, env, ctx);
					}
				};
			`,
		},
		bundle: true,
		write: false,
		format: "esm",
		platform: "neutral",
		external: ["cloudflare:*", "node:*"],
		define: { "import.meta.env.MODE": '"test"' },
		plugins: [{
			name: "stub-unrelated-worker-surfaces",
			setup(builder) {
				const stubs = {
					"react-router": "export const createRequestHandler = () => () => new Response(null, { status: 404 });",
					agents: "export const routeAgentRequest = () => null;",
					"./agent/index": "export class EmailAgent {}",
					"./mcp/index": "export const serveMcp = () => new Response(null, { status: 404 });",
					"virtual:react-router/server-build": "export default {};",
				};
				builder.onResolve({ filter: /^(react-router|agents|\.\/(agent|mcp)\/index|virtual:react-router\/server-build)$/ },
					({ path }) => ({ path, namespace: "fixture" }));
				builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }) => ({ contents: stubs[path] }));
				builder.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({
					path: fileURLToPath(new URL("./smtp-socket-fixture.ts", import.meta.url)),
				}));
			},
		}],
	});
	const secret = "local-attachment-integration-secret";
	const mf = new Miniflare({
		modules: true,
		script: bundle.outputFiles[0].text,
		compatibilityDate: "2025-11-28",
		compatibilityFlags: ["nodejs_compat"],
		d1Databases: ["DB"],
		r2Buckets: ["ATTACHMENTS"],
		bindings: { SESSION_SECRET: secret, SMTP_USER: "smtp@example.com", SMTP_PASS: "fixture", SMTP_HOST: "smtp.example.com" },
		outboundService: () => new Response("External I/O disabled", { status: 503 }),
	});
	t.after(() => mf.dispose());
	const request = (path, { token, headers, ...init } = {}) => {
		const requestHeaders = new Headers(headers);
		if (token) requestHeaders.set("Cookie", `session=${token}`);
		return mf.dispatchFetch(`http://localhost${path}`, { ...init, headers: requestHeaders });
	};
	assert.equal((await request("/__test/init")).status, 204);
	const db = await mf.getD1Database("DB");
	const bucket = await mf.getR2Bucket("ATTACHMENTS");
	await db.batch([
		db.prepare(`INSERT INTO mailboxes (id, email, name, created_at) VALUES
			('a@example.com', 'a@example.com', 'A', datetime('now')),
			('b@example.com', 'b@example.com', 'B', datetime('now'))`),
		db.prepare(`INSERT INTO users (id, email, role, status, password_hash, created_at) VALUES
			('admin', 'admin@local', 'owner', 'active', 'fixture', datetime('now')),
			('reader', 'reader@local', 'read_only', 'active', 'fixture', datetime('now'))`),
		db.prepare(`INSERT INTO mailbox_permissions (user_id, mailbox_id, role, created_at)
			VALUES ('reader', 'a@example.com', 'read_only', datetime('now'))`),
		db.prepare(`INSERT INTO automation_rules (id, mailbox_id, match_field, match_value, actions, enabled, created_at)
			VALUES ('file-report', 'a@example.com', 'subject', 'Report', ?, 1, datetime('now'))`)
			.bind(JSON.stringify([{ type: "file", folder: "inbox" }, { type: "file", folder: "archive" }])),
	]);
	const token = (id) => new SignJWT({ id }).setProtectedHeader({ alg: "HS256" }).setIssuedAt()
		.setExpirationTime("1h").sign(new TextEncoder().encode(secret));
	const owner = await token("admin");
	const reader = await token("reader");
	return { request, db, bucket, owner, reader };
}

test("inbound email keeps conversations in D1 and opens its R2 attachments from authorized mailbox views", async (t) => {
	const { request, db, bucket, owner, reader } = await mailboxWorker(t);
	const raw = [
		"From: Sender <sender@example.com>",
		"To: a@example.com",
		"Subject: Report",
		"Message-ID: <report@example.com>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="test-boundary"',
		"",
		"--test-boundary",
		"Content-Type: text/plain",
		"",
		"Conversation body in SQL.",
		"--test-boundary",
		'Content-Type: text/plain; name="report.txt"',
		"Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.txt",
		"",
		"Attachment bytes in R2.",
		"--test-boundary",
		'Content-Type: text/html; name="unsafe.html"',
		'Content-Disposition: attachment; filename="unsafe.html"',
		"",
		"<h1>Blocked by MIME policy</h1>",
		"--test-boundary--",
		"",
	].join("\r\n");
	assert.equal((await request("/__test/receive", { method: "POST", body: raw })).status, 204);
	const plainMessage = "From: sender@example.com\r\nTo: a@example.com\r\nSubject: Hello\r\n\r\nPlain conversation.";
	assert.equal((await request("/__test/receive", { method: "POST", body: plainMessage })).status, 204);
	assert.equal((await db.prepare("SELECT body FROM emails WHERE subject = 'Hello'").first("body")).trim(), "Plain conversation.");
	const { results: messages } = await db.prepare("SELECT id, thread_id, body FROM emails WHERE subject = 'Report' ORDER BY id").all();
	assert.equal(messages.length, 2);
	const [message, copy] = messages;
	assert.equal(copy.id, `${message.id}-c1`);
	assert.equal(message.body.trim(), "Conversation body in SQL.");
	const file = await db.prepare("SELECT * FROM attachments WHERE scan_status = 'available'").first();
	assert.equal(file.email_id, message.id);
	assert.equal(file.mailbox_id, "a@example.com");
	assert.equal(file.storage_backend, "r2");
	assert.equal(file.filename, "résumé.txt");
	assert.deepEqual((await bucket.list()).objects.map((object) => object.key), [file.r2_key]);
	const object = await bucket.get(file.r2_key);
	assert.equal((await object.text()).trim(), "Attachment bytes in R2.");
	assert.equal(object.size, file.size);

	const mailboxPath = "/api/v1/mailboxes/a%40example.com";
	const originalPath = `${mailboxPath}/emails/${message.id}`;
	const copyPath = `${mailboxPath}/emails/${copy.id}`;
	const link = `${copyPath}/attachments/${file.id}`;
	const detail = await (await request(copyPath, { token: reader })).json();
	assert.deepEqual(detail.attachments.map((attachment) => attachment.scanStatus).sort(), ["available", "quarantined"]);
	const thread = await (await request(`${mailboxPath}/threads/${message.thread_id}`, { token: reader })).json();
	assert.deepEqual(thread.map((email) => email.attachments.length), [2, 2]);
	const search = await (await request(`${mailboxPath}/search?has_attachment=true`, { token: reader })).json();
	assert.equal(search.totalCount, 2);

	assert.equal((await request(link)).status, 401);
	assert.equal((await request(link.replace("a%40", "b%40"), { token: reader })).status, 403);
	assert.equal((await request(link.replace("a%40", "b%40"), { token: owner })).status, 404);
	assert.equal((await request(`${copyPath}/attachments/${detail.attachments.find((item) => item.scanStatus === "quarantined").id}`, { token: reader })).status, 404);
	const preview = await request(link, { token: reader });
	assert.equal(preview.status, 200);
	assert.equal(preview.headers.get("Content-Type"), "text/plain");
	assert.match(preview.headers.get("Content-Disposition"), /^inline; .*filename\*=UTF-8''r%C3%A9sum%C3%A9\.txt$/);
	assert.equal(preview.headers.get("Cache-Control"), "private, no-store");
	assert.equal((await preview.text()).trim(), "Attachment bytes in R2.");

	assert.equal((await request(originalPath, { token: owner, method: "DELETE" })).status, 204);
	assert.equal((await request(`${originalPath}/attachments/${file.id}`, { token: owner })).status, 404);
	assert.equal((await request(link, { token: reader })).status, 200);
	assert.equal((await request(copyPath, { token: owner, method: "DELETE" })).status, 204);
	assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM attachments").first("count"), 0);
	assert.equal(await db.prepare("SELECT object_key FROM r2_attachment_deletions").first("object_key"), file.r2_key);
	assert.equal((await request("/__test/cron")).status, 204);
	assert.equal(await bucket.head(file.r2_key), null);
	assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM r2_attachment_deletions").first("count"), 0);
});

test("composer files survive editing a draft and reach SMTP and Sent exactly once", async (t) => {
	const { request, db, bucket, owner, reader } = await mailboxWorker(t);
	const route = "/api/v1/mailboxes/a%40example.com";
	const post = async (path, payload, token = owner) => {
		const form = payload instanceof FormData
			? new Request("http://localhost", { method: "POST", body: payload })
			: null;
		return request(path, {
			method: "POST", token,
			body: form ? await form.arrayBuffer() : JSON.stringify(payload),
			headers: form?.headers ?? { "Content-Type": "application/json" },
		});
	};
	const upload = (draft, files) => {
		const form = new FormData();
		form.set("draft", JSON.stringify(draft));
		for (const file of files) form.append("files", file);
		return form;
	};
	await db.prepare(`INSERT INTO emails (id, mailbox_id, folder_id, subject, date, thread_id, message_id, email_references)
		VALUES ('original', 'a@example.com', 'inbox', 'Question', datetime('now'), 'question-thread', 'question@example.com', '["root@example.com"]')`).run();
	const draft = {
		draft_id: "compose-draft",
		to: '"Tester, One" <one@example.com>, two@example.com',
		cc: "copy@example.com",
		bcc: "hidden@example.com",
		subject: "Re: Question",
		body: "<p>See the attached files.</p>\n.line starting with a dot",
		in_reply_to: "original",
		thread_id: "question-thread",
	};
	const doc = new File(["A report"], "résumé.txt", { type: "text/plain" });
	const removed = new File(["Remove this file"], "removed.txt", { type: "text/plain" });
	const binary = Uint8Array.from({ length: 29_301 }, (_, index) => index % 256);
	const longName = "資料".repeat(18) + ".zip";
	const zip = new File([binary], longName, { type: "application/zip" });
	const firstUpload = upload(draft, [doc, removed]);
	assert.equal((await post(`${route}/drafts`, firstUpload, reader)).status, 403);
	const savedResponse = await post(`${route}/drafts`, firstUpload);
	assert.equal(savedResponse.status, 201, await savedResponse.clone().text());
	const saved = await savedResponse.json();
	assert.equal(saved.attachments.length, 2);
	assert.equal((await db.prepare("SELECT body FROM emails WHERE id = ?").bind(saved.draft_id).first("body")), draft.body);
	assert.equal((await bucket.list()).objects.length, 2);
	const savedText = saved.attachments.find((file) => file.filename === doc.name);
	const savedRemoved = saved.attachments.find((file) => file.filename === removed.name);
	const removedKey = await db.prepare("SELECT r2_key FROM attachments WHERE id = ?").bind(savedRemoved.id).first("r2_key");

	const otherRoute = "/api/v1/mailboxes/b%40example.com";
	assert.equal((await post(`${otherRoute}/drafts`, { ...draft, draft_id: "other", retained_attachment_ids: [savedText.id] })).status, 409);
	const tooLarge = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "too-large.bin");
	const oversized = await post(`${route}/drafts`, upload({ ...draft, draft_id: "oversized" }, [tooLarge]));
	assert.equal(oversized.status, 422, await oversized.clone().text());

	const edit = await post(`${route}/drafts`, upload({ ...draft, retained_attachment_ids: [savedText.id] }, [zip]));
	assert.equal(edit.status, 201, await edit.clone().text());
	const updated = await edit.json();
	assert.deepEqual(updated.attachments.map((file) => file.filename).sort(), [doc.name, zip.name].sort());
	assert.ok(updated.attachments.some((file) => file.id === savedText.id));
	assert.equal(await db.prepare("SELECT COUNT(*) AS count FROM attachments WHERE email_id = ?").bind(draft.draft_id).first("count"), 2);
	assert.equal((await request("/__test/cron")).status, 204);
	assert.equal(await bucket.head(removedKey), null);
	assert.equal((await bucket.list()).objects.length, 2);

	const draftRoute = `${route}/drafts/${draft.draft_id}`;
	const reopened = await request(`${route}/emails/${draft.draft_id}`, { token: owner });
	assert.deepEqual((await reopened.json()).attachments, updated.attachments);
	assert.equal((await post(`${draftRoute}/send`, { idempotencyKey: "unapproved" })).status, 409);
	assert.equal((await post(`${draftRoute}/approve`, { revision: saved.revision })).status, 409);
	assert.equal((await post(`${draftRoute}/approve`, { revision: updated.revision })).status, 200);
	const sendPayload = { idempotencyKey: "send-key" };
	const sentResponse = await post(`${draftRoute}/send`, sendPayload);
	assert.equal(sentResponse.status, 200, await sentResponse.clone().text());
	const sent = await sentResponse.json();
	assert.equal(sent.sentId, draft.draft_id);
	assert.equal((await post(`${draftRoute}/send`, sendPayload)).status, 200);
	const captured = await (await request("/__test/smtp")).json();
	assert.equal(captured.length, 1);
	assert.deepEqual(captured[0].recipients, ["one@example.com", "two@example.com", "copy@example.com", "hidden@example.com"]);
	const delivered = await PostalMime.parse(captured[0].data);
	assert.equal(delivered.subject, draft.subject);
	assert.equal(delivered.bcc, undefined);
	assert.equal(delivered.inReplyTo, "<question@example.com>");
	assert.equal(delivered.references, "<root@example.com> <question@example.com>");
	assert.match(delivered.html, /\.line starting with a dot/);
	assert.equal(delivered.attachments.length, 2);
	const deliveredText = delivered.attachments.find((file) => file.filename === doc.name);
	assert.equal(new TextDecoder().decode(deliveredText.content), "A report");
	const deliveredZip = delivered.attachments.find((file) => file.filename === zip.name);
	assert.equal(deliveredZip.mimeType, "application/zip");
	assert.deepEqual(new Uint8Array(deliveredZip.content), binary);

	const sentPath = `${route}/emails/${sent.sentId}`;
	const sentEmail = await (await request(sentPath, { token: owner })).json();
	assert.equal(sentEmail.folder_id, "sent");
	assert.deepEqual(sentEmail.attachments, updated.attachments);
	const sentZip = sentEmail.attachments.find((file) => file.filename === zip.name);
	const zipResponse = await request(`${sentPath}/attachments/${sentZip.id}`, { token: owner });
	assert.equal(zipResponse.status, 200);
	assert.match(zipResponse.headers.get("Content-Disposition"), /^attachment;/);
	assert.deepEqual(new Uint8Array(await zipResponse.arrayBuffer()), binary);
});
