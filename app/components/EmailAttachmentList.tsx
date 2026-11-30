// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { PaperclipIcon, FileIcon, ImageIcon } from "@phosphor-icons/react";
import { formatBytes, getAttachmentUrl } from "~/lib/utils";
import type { Attachment } from "~/types";

interface EmailAttachmentListProps {
	mailboxId?: string;
	emailId: string;
	attachments?: Attachment[];
	className?: string;
	showHeading?: boolean;
}

export default function EmailAttachmentList({
	mailboxId,
	emailId,
	attachments,
	className,
	showHeading = false,
}: EmailAttachmentListProps) {
	if (!mailboxId) return null;

	const files = attachments ?? [];
	if (files.length === 0) return null;

	return (
		<div className={className}>
			{showHeading && (
				<div className="flex items-center gap-2 mb-2">
					<PaperclipIcon size={14} className="text-white/40" />
					<span className="text-[12px] font-medium text-white/50">
						{files.length} attachment{files.length !== 1 ? "s" : ""}
					</span>
				</div>
			)}
			<div className="flex flex-wrap gap-2">
				{files.map((attachment) => {
					const url = getAttachmentUrl(mailboxId, emailId, attachment.id);
					const Icon = attachment.mimetype.startsWith("image/") ? ImageIcon : FileIcon;
					const available = attachment.scanStatus === "available";
					const File = available ? "a" : "span";

					return (
						<File
							key={attachment.id}
							{...(available ? {
								href: url, target: "_blank", rel: "noopener noreferrer",
								"aria-label": `Open ${attachment.filename} in a new tab`,
							} : {})}
							className={`flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-2 text-[12px] no-underline ${available ? "transition-colors hover:bg-white/[0.06]" : ""}`}
						>
							<Icon size={16} className="text-white/40 shrink-0" />
							<span className="text-white/80 font-medium truncate max-w-[150px]">
								{attachment.filename}
							</span>
							<span className="text-white/50 text-[11px]">
								{available ? formatBytes(attachment.size) : attachment.scanStatus === "pending" ? "Processing" : "Unavailable"}
							</span>
						</File>
					);
				})}
			</div>
		</div>
	);
}
