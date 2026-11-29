/**
 * Bounded response decoding. An oversized body is an error, never partial page
 * content. A binary body is kept whole as well as decoded, so the tool can save
 * the bytes for the caller (index.ts), the way Claude Code's WebFetch does.
 */

import type { FetchFailure } from "./text.ts";

/** A fetch that failed for a reason the profile words (text.ts FetchFailure). */
export class WebFetchFailure extends Error {
	constructor(readonly failure: FetchFailure) {
		super(`web_fetch failed: ${failure.kind}`);
	}
}

/** Match Claude Code's 10 MiB response limit; pagination happens only after a complete download. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

/** A response's media type without its parameters, lowercased (`Text/HTML; charset=utf-8` is `text/html`). */
export function mediaType(contentType: string): string {
	return contentType.split(";", 1)[0].trim().toLowerCase();
}

/** An RFC 9110 media type: a token, one `/`, a token. */
const WELL_FORMED_MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/i;

/**
 * A media type (`mediaType`) fit to show outside a page's frame: the
 * Content-Type header is the server's text, so anything but a well-formed
 * `type/subtype` is shown as `unknown`.
 */
export function shownMediaType(mime: string): string {
	return WELL_FORMED_MEDIA_TYPE.test(mime) ? mime : "unknown";
}

/**
 * Whether a media type (`mediaType`) is binary, by Claude Code's rule: every
 * type but text, JSON, XML, JavaScript and form data. A response with no type
 * is not binary.
 */
export function isBinaryMediaType(mime: string): boolean {
	if (!mime) return false;
	if (mime.startsWith("text/")) return false;
	if (mime === "application/json" || mime.endsWith("+json")) return false;
	if (mime === "application/xml" || mime.endsWith("+xml")) return false;
	if (mime.startsWith("application/javascript")) return false;
	return mime !== "application/x-www-form-urlencoded";
}

/** A response body: its text, and for a binary type (`isBinaryMediaType`) its bytes as well. */
export interface ResponseBody {
	text: string;
	/** The raw bytes of a binary body; its `text` is them decoded as UTF-8. */
	bytes?: Buffer;
}

/**
 * Read a body within `MAX_BODY_BYTES`. Text is decoded with the response's
 * charset; a binary body is decoded as UTF-8 (the page text the model sees)
 * and its bytes are kept.
 */
export async function readResponseBody(response: Response, signal?: AbortSignal): Promise<ResponseBody> {
	const contentType = response.headers.get("content-type") ?? "";
	const binary = isBinaryMediaType(mediaType(contentType));
	const charset = binary ? "utf-8" : (/\bcharset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] ?? "utf-8");
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(charset);
	} catch {
		// A label the WHATWG decoder does not know (`utf8mb4`): read it as UTF-8, as before.
		decoder = new TextDecoder("utf-8");
	}
	const reader = response.body?.getReader();
	if (!reader) return { text: "", ...(binary ? { bytes: Buffer.alloc(0) } : {}) };
	const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
	signal?.addEventListener("abort", onAbort, { once: true });
	let size = 0;
	let text = "";
	const chunks: Uint8Array[] = [];
	try {
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			signal?.throwIfAborted();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BODY_BYTES) throw new WebFetchFailure({ kind: "tooLarge", limitMiB: MAX_BODY_BYTES / (1024 * 1024) });
			// A binary body is decoded once, whole, below.
			if (binary) chunks.push(value);
			else text += decoder.decode(value, { stream: true });
		}
		if (!binary) return { text: text + decoder.decode() };
		const bytes = Buffer.concat(chunks);
		return { text: decoder.decode(bytes), bytes };
	} finally {
		signal?.removeEventListener("abort", onAbort);
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/** File extensions by media type, for a saved binary body. */
const EXTENSIONS: Record<string, string> = {
	"application/pdf": "pdf",
	"application/zip": "zip",
	"application/gzip": "gz",
	"application/x-gzip": "gz",
	"application/x-tar": "tar",
	"application/x-7z-compressed": "7z",
	"application/vnd.rar": "rar",
	"application/msword": "doc",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
	"application/vnd.ms-excel": "xls",
	"application/vnd.ms-powerpoint": "ppt",
	"application/wasm": "wasm",
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/bmp": "bmp",
	"image/tiff": "tiff",
	"image/x-icon": "ico",
	"image/vnd.microsoft.icon": "ico",
	"image/avif": "avif",
	"audio/mpeg": "mp3",
	"audio/wav": "wav",
	"audio/ogg": "ogg",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"font/woff": "woff",
	"font/woff2": "woff2",
	"font/ttf": "ttf",
	"font/otf": "otf",
};

/** Leading bytes that name a format when the media type does not (`application/octet-stream`), as Claude Code also sniffs. */
const SIGNATURES: [prefix: number[], extension: string][] = [
	[[0x25, 0x50, 0x44, 0x46, 0x2d], "pdf"],
	[[0x89, 0x50, 0x4e, 0x47], "png"],
	[[0xff, 0xd8, 0xff], "jpg"],
	[[0x47, 0x49, 0x46, 0x38], "gif"],
	[[0x50, 0x4b, 0x03, 0x04], "zip"],
	[[0x1f, 0x8b], "gz"],
];

/** The extension a saved binary body gets: by its media type, else by its leading bytes, else `bin`. */
export function binaryExtension(bytes: Uint8Array, mime: string): string {
	const known = EXTENSIONS[mime];
	if (known) return known;
	const signed = SIGNATURES.find(([prefix]) => prefix.every((byte, i) => bytes[i] === byte));
	return signed?.[1] ?? "bin";
}
