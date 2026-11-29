import type { WebFetchResultText } from "./text.ts";

/** The words around a fetched page (text.ts `page`). */
export type PageWords = WebFetchResultText["page"];

/** The title is page content too; include it when applying a reader's input limit. */
export function pageText(words: PageWords, text: string, title?: string): string {
	return [title ? words.title(title) : undefined, text].filter((part) => part !== undefined).join("\n\n");
}

/** The tag the web-fetch agent's page frame puts around a page's text (text.ts `frame`). */
export const FETCHED_TAG = "fetched-web-content";

/** An opening or closing `FETCHED_TAG`, any case. */
const FETCHED_TAG_PATTERN = new RegExp(`</?${FETCHED_TAG}\\b`, "gi");

/** Page text that cannot open or close the agent frame's tag: a tag in the page loses its `<`. Idempotent. */
export function escapeFetchedContent(text: string): string {
	return text.replace(FETCHED_TAG_PATTERN, (tag) => tag.replace("<", "&lt;"));
}

/** Stable framing for fetched text, shared by the reader prompt and model-facing results. */
export function pageContent(words: PageWords, text: string, title?: string): string {
	const content = pageText(words, text, title);
	// A page (including its title) cannot close its own data boundary. Keep the
	// framing deterministic so identical reader calls retain their cache prefix.
	const escaped = content.replace(/<\/?page\b/gi, (tag) => tag.replace("<", "&lt;"));
	return [words.before, "<page>", escaped, "</page>", words.after].join("\n");
}
