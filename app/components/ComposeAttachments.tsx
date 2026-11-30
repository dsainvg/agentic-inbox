import { Button } from "@cloudflare/kumo";
import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import { useRef } from "react";
import { formatBytes } from "~/lib/utils";

export interface ComposeAttachment {
	id: string;
	name: string;
	size: number;
	file?: File;
}

interface ComposeAttachmentsProps {
	attachments: ComposeAttachment[];
	addAttachments: (files: File[]) => void;
	removeAttachment: (id: string) => void;
	disabled: boolean;
}

export default function ComposeAttachments({ attachments, addAttachments, removeAttachment, disabled }: ComposeAttachmentsProps) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className="space-y-2">
			<input
				ref={input}
				type="file"
				multiple
				hidden
				disabled={disabled}
				onChange={(event) => {
					addAttachments(Array.from(event.currentTarget.files ?? []));
					event.currentTarget.value = "";
				}}
			/>
			<Button type="button" variant="secondary" size="sm" disabled={disabled}
				icon={<PaperclipIcon size={16} />} onClick={() => input.current?.click()}>
				Attach files
			</Button>
			{attachments.length > 0 && (
				<ul className="flex flex-wrap gap-2" aria-label="Attached files">
					{attachments.map(({ id, name, size }) => (
						<li key={id} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-white/[0.1] px-2.5 py-1 text-xs">
							<span className="truncate text-white/85" title={name}>{name}</span>
							<span className="shrink-0 text-white/55">{formatBytes(size)}</span>
							<Button type="button" variant="ghost" shape="square" size="sm" disabled={disabled}
								icon={<XIcon size={14} />} aria-label={`Remove ${name}`} onClick={() => removeAttachment(id)} />
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
