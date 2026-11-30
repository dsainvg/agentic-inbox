// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { connect } from "cloudflare:sockets";
import { addressParser } from "postal-mime";
import { smtpMessageChunks, type SmtpMessage } from "./smtp-message";

export interface SendSmtpOptions extends SmtpMessage {
	host?: string;
	port?: number | string;
	user?: string;
	pass?: string;
	bcc?: string | string[];
}

export class SmtpDeliveryUncertainError extends Error {
	constructor(cause: unknown) {
		super("The mail server did not confirm delivery. Check with your mail provider before trying again.", { cause });
	}
}

/**
 * Sends an email using Cloudflare Workers TCP sockets over SMTP (e.g., Gmail SMTP).
 */
export async function sendSmtpEmail(options: SendSmtpOptions): Promise<{ messageId: string }> {
	const host = (options.host || "smtp.gmail.com").trim();
	const port = Number(options.port || 465);
	const user = (options.user || "").trim();
	const pass = (options.pass || "").trim();

	if (!user || !pass) {
		throw new Error("SMTP_USER and SMTP_PASS environment variables are required for SMTP sending.");
	}

	const isTls = port === 465;
	const socket = connect(
		{ hostname: host, port },
		{ secureTransport: isTls ? "on" : "starttls", allowHalfOpen: false },
	);

	const writer = socket.writable.getWriter();
	const reader = socket.readable.getReader();
	const decoder = new TextDecoder();

	let readBuffer = "";

	async function readResponse(): Promise<{ code: number; text: string }> {
		while (true) {
			const { value, done } = await reader.read();
			if (done) throw new Error("SMTP server closed connection unexpectedly");
			readBuffer += decoder.decode(value, { stream: true });

			const lines = readBuffer.split("\r\n");
			for (let i = 0; i < lines.length - 1; i++) {
				const line = lines[i];
				if (/^\d{3} /.test(line)) {
					const code = Number(line.substring(0, 3));
					const text = readBuffer;
					readBuffer = lines.slice(i + 1).join("\r\n");
					return { code, text };
				}
			}
		}
	}

	async function sendCommand(cmd: string, expectedCode = 250): Promise<{ code: number; text: string }> {
		const encoder = new TextEncoder();
		await writer.write(encoder.encode(cmd + "\r\n"));
		const res = await readResponse();
		if (res.code !== expectedCode && Math.floor(res.code / 100) !== Math.floor(expectedCode / 100)) {
			throw new Error(`SMTP Error [cmd: ${cmd.split(" ")[0]}]: ${res.text.trim()}`);
		}
		return res;
	}

	try {
		const banner = await readResponse();
		if (banner.code !== 220) throw new Error(`SMTP Banner Error: ${banner.text}`);

		await sendCommand("EHLO agentic-inbox", 250);

		// AUTH LOGIN
		await sendCommand("AUTH LOGIN", 334);
		await sendCommand(btoa(user), 334);
		await sendCommand(btoa(pass), 235);

		// MAIL FROM
		await sendCommand(`MAIL FROM:<${user}>`, 250);

		// RCPT TO
		const recipients = [options.to, options.cc, options.bcc].flatMap((value) =>
			addressParser([value ?? []].flat().join(", "), { flatten: true })
				.flatMap(({ address }) => address && !/[\r\n<>]/.test(address) ? [address] : []),
		);
		if (!recipients.length) throw new Error("No valid SMTP recipients");
		for (const rcpt of recipients) {
			await sendCommand(`RCPT TO:<${rcpt}>`, 250);
		}

		// DATA
		await sendCommand("DATA", 354);

		const messageId = `<${crypto.randomUUID()}@${host}>`;
		const encoder = new TextEncoder();
		for (const chunk of smtpMessageChunks(options, messageId)) await writer.write(encoder.encode(chunk));
		let dataRes: Awaited<ReturnType<typeof readResponse>>;
		try {
			await writer.write(encoder.encode(".\r\n"));
			dataRes = await readResponse();
		} catch (error) {
			throw new SmtpDeliveryUncertainError(error);
		}
		if (dataRes.code !== 250) {
			throw new Error(`SMTP DATA Error: ${dataRes.text}`);
		}

		await sendCommand("QUIT", 221).catch(() => {});
		return { messageId };
	} finally {
		try {
			writer.releaseLock();
			reader.releaseLock();
			socket.close();
		} catch {}
	}
}
