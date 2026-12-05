// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "\u2013",
	mdash: "\u2014",
	hellip: "\u2026",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201c",
	rdquo: "\u201d",
	copy: "\u00a9",
	reg: "\u00ae",
	trade: "\u2122",
};

const HTML_TAG_OR_COMMENT_RE = /<\/?[a-z][a-z0-9]*(?:\s[^>]*)?\/?>|<!--/i;

/**
 * Decode common named and numeric HTML entities in a single pass.
 */
export function decodeHtmlEntities(text: string): string {
	if (!text) return "";
	return text.replace(
		/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
		(match, dec?: string, hex?: string, name?: string) => {
			if (dec !== undefined) {
				const code = Number.parseInt(dec, 10);
				return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
					? String.fromCodePoint(code)
					: match;
			}
			if (hex !== undefined) {
				const code = Number.parseInt(hex, 16);
				return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
					? String.fromCodePoint(code)
					: match;
			}
			if (name !== undefined) {
				return NAMED_ENTITIES[name.toLowerCase()] ?? match;
			}
			return match;
		},
	);
}

/**
 * Remove non-visible HTML blocks (<style>, <script>, <head>, <title>,
 * <noscript>, <template>, <xml>, and HTML/MSO comments), including
 * trailing unclosed blocks from truncated snippets.
 */
export function stripNonVisibleHtmlBlocks(html: string): string {
	if (!html) return "";
	return html
		.replace(/<(style|script|title|noscript|template|xml)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
		.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(?:style|script|title|noscript|template|xml)\b[^>]*>[\s\S]*$/gi, "")
		.replace(/<!--[\s\S]*$/g, "");
}

/**
 * Convert an HTML (or plain-text) email body into clean plain text.
 * Removes non-visible blocks such as <style> CSS rules before stripping tags.
 */
export function htmlToText(
	html: string,
	options: { multiline?: boolean } = {},
): string {
	if (!html) return "";

	if (!HTML_TAG_OR_COMMENT_RE.test(html)) {
		const normalized = html.replace(/\r\n?/g, "\n");
		return options.multiline
			? normalized.trim()
			: normalized.replace(/\s+/g, " ").trim();
	}

	const visible = stripNonVisibleHtmlBlocks(html).replace(/\s+/g, " ");

	if (!options.multiline) {
		const plain = visible
			.replace(/<\/?(?:p|div|br|li|tr|td|th|h[1-6]|blockquote|section|article|header|footer|hr)\b[^>]*>/gi, " ")
			.replace(/<[^>]*>/g, "")
			.replace(/<[^>]*$/g, "");
		return decodeHtmlEntities(plain).replace(/\s+/g, " ").trim();
	}

	const withBreaks = visible
		.replace(/<br\b[^>]*\/?>/gi, "\n")
		.replace(/<\/(?:p|h[1-6]|blockquote)\s*>/gi, "\n\n")
		.replace(/<\/(?:div|li|tr|section|article|header|footer)\s*>/gi, "\n")
		.replace(/[ \t]*\n[ \t]*/g, "\n")
		.replace(/([^\n])<(?:div|p|li|tr|h[1-6]|blockquote|section|article|header|footer|hr)\b[^>]*\/?>/gi, "$1\n")
		.replace(/<(?:td|th)\b[^>]*>/gi, " ")
		.replace(/<[^>]*>/g, "")
		.replace(/<[^>]*$/g, "");

	return decodeHtmlEntities(withBreaks)
		.replace(/[ \t]*\n[ \t]*/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
