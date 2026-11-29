/**
 * Saving a fetched binary body for the caller (no pi imports), as Claude
 * Code's WebFetch does: beside the session's persisted outputs
 * (lib/request/persisted-output.ts toolResultsDir), as
 * `webfetch-<ms>-<6 chars>.<ext>`.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { binaryExtension } from "./response.ts";

/** Where the bytes were saved, or why they could not be (the system's own message). */
export type SavedBinary = { path: string } | { error: string };

/** Save `bytes` in `dir`, named by the time, six random characters and an extension for `mime` (response.ts binaryExtension). */
export async function saveBinary(bytes: Uint8Array, mime: string, dir: string): Promise<SavedBinary> {
	try {
		await mkdir(dir, { recursive: true });
		const path = join(dir, `webfetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${binaryExtension(bytes, mime)}`);
		await writeFile(path, bytes);
		return { path };
	} catch (error) {
		return { error: (error as Error).message };
	}
}
