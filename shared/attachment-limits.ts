const MIB = 1024 * 1024;

export const MAX_COMPOSE_FILES = 20;
export const MAX_COMPOSE_FILE_SIZE = 10 * MIB;
export const MAX_COMPOSE_FILE_TOTAL = 18 * MIB;
export const MAX_COMPOSE_UPLOAD_SIZE = MAX_COMPOSE_FILE_TOTAL + MIB;

export function composeAttachmentError(files: ReadonlyArray<{ size: number }>): string | null {
	if (files.length > MAX_COMPOSE_FILES) return "Attach up to 20 files per message.";
	if (files.some((file) => file.size > MAX_COMPOSE_FILE_SIZE)) return "Each file must be 10 MiB or smaller.";
	if (files.reduce((total, file) => total + file.size, 0) > MAX_COMPOSE_FILE_TOTAL) {
		return "Attachments must total 18 MiB or less.";
	}
	return null;
}
