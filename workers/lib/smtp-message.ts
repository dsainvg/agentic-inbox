export interface SmtpAttachment {
	filename: string;
	mimeType: string;
	bytes: ArrayBuffer;
}

export interface SmtpMessage {
	from: string;
	to: string | string[];
	cc?: string | string[];
	replyTo?: string;
	subject: string;
	html?: string;
	text?: string;
	headers?: Record<string, string>;
	attachments?: SmtpAttachment[];
}

const CRLF = "\r\n";
const headerValue = (value: string) => value.replace(/[\r\n]+/g, " ");
const addresses = (value: string | string[]) => headerValue(Array.isArray(value) ? value.join(", ") : value);
const boundary = () => `agentic-inbox-${crypto.randomUUID()}`;
const transferEncoding = "Content-Transfer-Encoding: base64";

function* base64MimeLines(bytes: Uint8Array): Generator<string> {
	// 57 input bytes encode to a single 76-character MIME line.
	const chunkSize = 57 * 512;
	for (let start = 0; start < bytes.length; start += chunkSize) {
		const encoded = btoa(String.fromCharCode(...bytes.subarray(start, start + chunkSize)));
		yield encoded.match(/.{1,76}/g)!.join(CRLF) + CRLF;
	}
}

function* textPart(text: string): Generator<string> {
	yield* base64MimeLines(new TextEncoder().encode(text.replace(/\r\n|\r|\n/g, CRLF)));
}

function encodeFilename(filename: string) {
	const name = filename.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
	// Keep each encoded code point together when folding the RFC 2231 parameter.
	const chunks: string[] = [""];
	for (const character of name) {
		const escaped = encodeURIComponent(character).replace(/['()*]/g, (symbol) =>
			`%${symbol.charCodeAt(0).toString(16).toUpperCase()}`,
		);
		if (chunks.at(-1)!.length + escaped.length > 54) chunks.push("");
		chunks[chunks.length - 1] += escaped;
	}
	if (chunks.length === 1) return `filename*=UTF-8''${chunks[0]}`;
	return chunks.map((chunk, index) => `filename*${index}*=${index === 0 ? "UTF-8''" : ""}${chunk}`).join(";\r\n ");
}

export function* smtpMessageChunks(message: SmtpMessage, messageId: string): Generator<string> {
	const mixed = message.attachments?.length ? boundary() : null;
	const alternative = message.html && message.text ? boundary() : null;
	const bodyType = alternative
		? `multipart/alternative; boundary="${alternative}"`
		: `${message.html ? "text/html" : "text/plain"}; charset=utf-8`;
	const from = headerValue(message.from);
	const headers = [
		`From: ${from.includes("<") ? from : `<${from}>`}`,
		`To: ${addresses(message.to)}`,
		`Subject: ${headerValue(message.subject)}`,
		`Message-ID: ${messageId}`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
	];
	if (message.cc) headers.push(`Cc: ${addresses(message.cc)}`);
	if (message.replyTo) headers.push(`Reply-To: ${headerValue(message.replyTo)}`);
	for (const [name, value] of Object.entries(message.headers ?? {})) {
		if (/^[a-z0-9-]+$/i.test(name)) headers.push(`${name}: ${headerValue(value)}`);
	}
	headers.push(`Content-Type: ${mixed ? `multipart/mixed; boundary="${mixed}"` : bodyType}`);
	if (!mixed && !alternative) headers.push(transferEncoding);
	yield headers.join(CRLF) + CRLF + CRLF;
	if (mixed) {
		yield `--${mixed}${CRLF}Content-Type: ${bodyType}${CRLF}${alternative ? "" : transferEncoding + CRLF}${CRLF}`;
	}
	if (alternative) {
		yield `--${alternative}${CRLF}Content-Type: text/plain; charset=utf-8${CRLF}${transferEncoding}${CRLF}${CRLF}`;
		yield* textPart(message.text!);
		yield `--${alternative}${CRLF}Content-Type: text/html; charset=utf-8${CRLF}${transferEncoding}${CRLF}${CRLF}`;
		yield* textPart(message.html!);
		yield `--${alternative}--${CRLF}`;
	} else {
		yield* textPart(message.html || message.text || "");
	}
	if (!mixed) return;
	for (const file of message.attachments!) {
		const type = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(file.mimeType)
			? file.mimeType
			: "application/octet-stream";
		yield `--${mixed}${CRLF}Content-Type: ${type}${CRLF}${transferEncoding}${CRLF}Content-Disposition: attachment;${CRLF} ${encodeFilename(file.filename)}${CRLF}${CRLF}`;
		yield* base64MimeLines(new Uint8Array(file.bytes));
	}
	yield `--${mixed}--${CRLF}`;
}
