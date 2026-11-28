/**
 * The web-fetch agent's page frame (pure): what web_fetch shows inside that
 * agent, in place of the reader model's answer, with the clip Claude Code
 * applies to a long page. text.ts words the frame from the facts decided here.
 *
 * The frame holds at most `FRAME_BUDGET` characters less the URL's and the
 * media type's lengths. A page text that fits is shown whole, from `offset`.
 * A longer one keeps its head verbatim, `SUMMARY_CHARS` short of the budget,
 * and a side call summarizes the rest for the call's request: it reads at
 * most `SUMMARY_READS` characters of the rest, and its summary is cut to
 * `SUMMARY_CHARS`. The frame then names the offset that reads on, unless the
 * summary covered everything. When the budget leaves no room for a summary,
 * the head alone is shown.
 */

import { STATUS_CODES } from "node:http";
import { escapeFetchedContent } from "./page-content.ts";
import type { FrameFacts } from "./text.ts";

/** The frame's room: a 50,000-character result less 2,000 for the "Fetched" line and the notes. */
export const FRAME_BUDGET = 48_000;
/** The share of the budget a long page's summary takes, and the summary's own cut. */
export const SUMMARY_CHARS = 8_000;
/** How much of a long page's rest the summary reads. */
export const SUMMARY_READS = 100_000;

/** The reason phrase of an HTTP status, as the frame names it. */
export function statusReason(status: number): string {
	return STATUS_CODES[status] ?? "Unknown";
}

/** A response's media type without its parameters (`text/html; charset=utf-8` is `text/html`). */
export function mediaType(contentType: string): string {
	return contentType.split(";", 1)[0].trim();
}

export interface FrameInput {
	/** The fetched URL. */
	url: string;
	status: number;
	/** The media type (`mediaType`). */
	mime: string;
	/** The page text, unescaped. */
	content: string;
	/** Where to start reading the page text (the call's `offset`). */
	offset: number;
	/** On a preapproved documentation site (preapproved.ts). */
	preapproved: boolean;
	/**
	 * Summarizes the rest of a long page for the call's request. A rejection
	 * leaves the rest unread; one after `signal` aborted is passed on.
	 */
	summarize(rest: string): Promise<string>;
	signal?: AbortSignal;
}

/** The text a long page's summary reads: the rest, cut to `SUMMARY_READS`, and whether it was cut. */
export function summaryInput(rest: string): { page: string; truncated: boolean } {
	return rest.length > SUMMARY_READS ? { page: rest.slice(0, SUMMARY_READS), truncated: true } : { page: rest, truncated: false };
}

/** What the frame shows for one call, the summary of a long page's rest included. */
export async function pageFrame(input: FrameInput): Promise<FrameFacts> {
	const text = escapeFetchedContent(input.content);
	const fromOffset = input.offset < text.length ? text.slice(input.offset) : "";
	const url = new URL(input.url).href;
	const facts = { url, preapproved: input.preapproved, status: input.status, reason: statusReason(input.status), mime: input.mime, total: text.length, offset: input.offset };
	const budget = Math.max(0, FRAME_BUDGET - (url.length + input.mime.length));
	if (fromOffset.length <= budget) return { ...facts, shown: fromOffset };

	const withSummary = budget > SUMMARY_CHARS;
	const shown = fromOffset.slice(0, withSummary ? budget - SUMMARY_CHARS : budget);
	const at = input.offset + shown.length;
	if (!withSummary) return { ...facts, shown, cut: { at } };

	const rest = fromOffset.slice(shown.length);
	const read = Math.min(rest.length, SUMMARY_READS);
	let summary: string | undefined;
	try {
		summary = escapeFetchedContent(await input.summarize(rest)).slice(0, SUMMARY_CHARS);
	} catch (error) {
		if (input.signal?.aborted) throw error;
	}
	// A summary of all of the rest leaves nothing to read on to; without one, reading on starts where the verbatim text stops.
	const readOn = summary === undefined ? at : rest.length === read ? undefined : at + read;
	return { ...facts, shown, cut: { at, rest: { length: rest.length, read, summary, readOn } } };
}
