// Run: node --test tests/email-html-preview.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as kumo from "@cloudflare/kumo";
import * as icons from "@phosphor-icons/react";

const root = resolve(import.meta.dirname, "..");

async function loadTsModule(entryPoint, externals = []) {
	const result = await build({
		absWorkingDir: root,
		entryPoints: [entryPoint],
		tsconfig: join(root, "tsconfig.cloudflare.json"),
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		target: "es2022",
		external: externals,
	});
	const mod = { exports: {} };
	const require = createRequire(import.meta.url);
	new Function("require", "module", "exports", result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

const OUTLOOK_EMAIL_HTML = `<html>
<head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
<style type="text/css" style="display:none;"> P {margin-top:0;margin-bottom:0;} </style>
</head>
<body dir="ltr">
<div style="font-family: Calibri, Arial, Helvetica, sans-serif; font-size: 12pt; color: rgb(0, 0, 0);">
Hi team,<br><br>
Please review the attached doc &amp; let me know.
</div>
<div>Best,<br>Alice</div>
</body>
</html>`;

test("htmlToText strips style blocks, head, comments, and decodes entities safely", async () => {
	const { htmlToText } = await loadTsModule("shared/html-to-text.ts");

	assert.equal(
		htmlToText(OUTLOOK_EMAIL_HTML),
		"Hi team, Please review the attached doc & let me know. Best, Alice",
	);

	assert.equal(
		htmlToText(OUTLOOK_EMAIL_HTML, { multiline: true }),
		"Hi team,\n\nPlease review the attached doc & let me know.\nBest,\nAlice",
	);

	const msoHtml = `
		<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
		<style><!-- P {margin-top:0;margin-bottom:0;} --></style>
		<script>window.alert(1)</script>
		<title>Hidden Title</title>
		<!--[if !mso]><!--><p>Visible &amp;lt;tag&amp;gt; &rsquo;ok&rsquo;</p><!--<![endif]-->
	`;
	assert.equal(htmlToText(msoHtml), "Visible &lt;tag&gt; \u2019ok\u2019");

	const truncatedSnippet = `<head><style type="text/css">P {margin-top:0;margin-bottom:0;`;
	assert.equal(htmlToText(truncatedSnippet), "");

	const plainText = "Line 1\nLine 2\nContact <support@example.com>";
	assert.equal(
		htmlToText(plainText, { multiline: true }),
		"Line 1\nLine 2\nContact <support@example.com>",
	);
});

test("app utils stripHtml, getSnippetText, and buildQuotedReplyBlock omit CSS and escape safely", async () => {
	const utils = await loadTsModule("app/lib/utils.ts", ["dompurify"]);

	const stripped = utils.stripHtml(OUTLOOK_EMAIL_HTML);
	assert.doesNotMatch(stripped, /margin-top:0|P \{/);
	assert.match(stripped, /^Hi team,/);

	const quoted = utils.buildQuotedReplyBlock(
		"2026-09-16T10:00:00Z",
		"Alice <alice@example.com>",
		OUTLOOK_EMAIL_HTML,
	);
	assert.doesNotMatch(quoted, /margin-top:0|P \{/);
	assert.match(quoted, /Alice &lt;alice@example\.com&gt; wrote:/);
	assert.match(quoted, /Hi team,<br><br>Please review the attached doc &amp; let me know\.<br>Best,<br>Alice/);

	const xssQuoted = utils.buildQuotedReplyBlock(
		"2026-09-16T10:00:00Z",
		"Eve <eve@example.com>",
		`<style>P {margin-top:0;}</style><p>&lt;img src=x onerror=alert(1)&gt;</p>`,
	);
	assert.doesNotMatch(xssQuoted, /<img|margin-top/);
	assert.match(xssQuoted, /&lt;img src=x onerror=alert\(1\)&gt;/);

	assert.equal(
		utils.getSnippetText(`<style>P {margin-top:0;margin-bottom:0;}</style><div>Hello world</div>`),
		"Hello world",
	);
});

test("worker email helpers stripHtmlToText and buildQuotedReplyBlock omit CSS and preserve line breaks", async () => {
	const helpers = await loadTsModule("workers/lib/email-helpers.ts", ["drizzle-orm", "drizzle-orm/d1", "drizzle-orm/sqlite-core"]);

	assert.equal(
		helpers.stripHtmlToText(OUTLOOK_EMAIL_HTML),
		"Hi team, Please review the attached doc & let me know. Best, Alice",
	);

	const quoted = helpers.buildQuotedReplyBlock({
		date: "2026-09-16T10:00:00Z",
		sender: "alice@example.com",
		body: OUTLOOK_EMAIL_HTML,
	});
	assert.doesNotMatch(quoted, /margin-top:0|P \{/);
	assert.match(quoted, /Hi team,<br><br>Please review the attached doc &amp; let me know\.<br>Best,<br>Alice/);
});

test("collapsed ThreadMessage preview omits CSS rules and EmailIframe hides non-visible elements", async () => {
	const result = await build({
		absWorkingDir: root,
		entryPoints: ["app/components/email-panel/ThreadMessage.tsx"],
		tsconfig: join(root, "tsconfig.cloudflare.json"),
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		jsx: "automatic",
		packages: "external",
	});
	const mod = { exports: {} };
	const require = createRequire(import.meta.url);
	new Function("require", "module", "exports", result.outputFiles[0].text)(
		(id) => (id === "@cloudflare/kumo" ? kumo : id === "@phosphor-icons/react" ? icons : require(id)),
		mod,
		mod.exports,
	);
	const ThreadMessage = mod.exports.default;

	const markup = renderToStaticMarkup(
		React.createElement(ThreadMessage, {
			email: {
				id: "msg-1",
				subject: "Test",
				sender: "alice@example.com",
				recipient: "bob@example.com",
				date: "2026-09-16T10:00:00Z",
				read: true,
				starred: false,
				body: OUTLOOK_EMAIL_HTML,
			},
			isLast: false,
			isExpanded: false,
			onToggleExpand() {},
		}),
	);
	assert.doesNotMatch(markup, /margin-top:0|P \{/);
	assert.match(markup, /Hi team, Please review the attached doc &amp; let me know\./);

	const iframeSrc = readFileSync(join(root, "app/components/EmailIframe.tsx"), "utf8");
	assert.match(iframeSrc, /ADD_FORBID_CONTENTS:\s*\["xml"\]/);
	assert.match(iframeSrc, /style, title, head, script, template, noscript, xml \{ display: none !important; \}/);
	const composeSrc = readFileSync(join(root, "app/hooks/useComposeForm.ts"), "utf8");
	assert.match(composeSrc, /stripHtml\(original\.body \|\| "", \{ multiline: true \}\)/);
});
