export const capturedMessages: Array<{ data: string; recipients: string[] }> = [];

export function connect() {
	let controller: ReadableStreamDefaultController<Uint8Array>;
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const reply = (line: string) => controller.enqueue(encoder.encode(line + "\r\n"));
	const readable = new ReadableStream<Uint8Array>({
		start(queue) {
			controller = queue;
			reply("220 fixture SMTP ready");
		},
	});
	let authenticating = 0;
	let writingData = false;
	const chunks: string[] = [];
	const recipients: string[] = [];
	const writable = new WritableStream<Uint8Array>({
		write(bytes) {
			const chunk = decoder.decode(bytes);
			if (writingData) {
				if (chunk !== ".\r\n") {
					chunks.push(chunk);
					return;
				}
				writingData = false;
				capturedMessages.push({ data: chunks.join("").replace(/^\.\./gm, "."), recipients });
				reply("250 message accepted");
			} else if (chunk.startsWith("AUTH LOGIN") || authenticating === 1) {
				authenticating++;
				reply("334 continue authentication");
			} else if (authenticating === 2) {
				authenticating = 0;
				reply("235 authenticated");
			} else if (chunk.startsWith("RCPT TO:")) {
				recipients.push(chunk.trim().slice("RCPT TO:<".length, -1));
				reply("250 recipient accepted");
			} else if (chunk === "DATA\r\n") {
				writingData = true;
				reply("354 send data");
			} else if (chunk === "QUIT\r\n") {
				reply("221 goodbye");
			} else {
				reply("250 OK");
			}
		},
	});
	return { readable, writable, close() { controller.close(); } };
}
