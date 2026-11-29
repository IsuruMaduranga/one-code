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
 * summary covered everything or the body is binary. When the budget leaves
 * no room for a summary, the head alone is shown.
 */

import { STATUS_CODES } from "node:http";
import { escapeFetchedContent } from "./page-content.ts";
import { shownMediaType } from "./response.ts";
import type { FrameFacts, WebFetchResultText } from "./text.ts";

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

/** A fetch inside the web-fetch agent that stopped short of a page: an answer about the page, not a failed call. */
export type AgentStop = { kind: "redirect"; originalUrl: string; redirectUrl: string; status: number } | { kind: "httpStatus"; status: number; retryAfter?: string };

const DAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const TIME = "\\d{2}:\\d{2}:\\d{2}";
/** RFC 9110's HTTP-date: IMF-fixdate, then the obsolete RFC 850 and asctime forms. */
const HTTP_DATE = new RegExp(
	`^(?:${DAY}, \\d{2} ${MONTH} \\d{4} ${TIME} GMT|(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, \\d{2}-${MONTH}-\\d{2} ${TIME} GMT|${DAY} ${MONTH} [ \\d]\\d ${TIME} \\d{4})$`,
);

/**
 * A Retry-After header fit to show outside a page's frame: seconds or an HTTP
 * date. Anything else is the server's free text, and is left out.
 */
export function shownRetryAfter(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (/^\d+$/.test(value)) return value;
	return HTTP_DATE.test(value) && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/** The web-fetch agent's result text for a stop, and the status's reason phrase it names. */
export function agentStopResult(words: Pick<WebFetchResultText, "agentRedirect" | "agentHttpStatus">, stop: AgentStop): { text: string; reason: string } {
	const reason = statusReason(stop.status);
	const text =
		stop.kind === "redirect"
			? words.agentRedirect({ originalUrl: stop.originalUrl, redirectUrl: stop.redirectUrl, status: stop.status, reason })
			: words.agentHttpStatus({ status: stop.status, reason, retryAfter: shownRetryAfter(stop.retryAfter) });
	return { text, reason };
}

export interface FrameInput {
	/** The fetched URL. */
	url: string;
	status: number;
	/** The media type (response.ts `mediaType`). */
	mime: string;
	/** The page text, unescaped. */
	content: string;
	/** Where to start reading the page text (the call's `offset`). */
	offset: number;
	/** On a preapproved documentation site (lib/rules/preapproved-hosts.ts). */
	preapproved: boolean;
	/** The body is binary (response.ts `isBinaryMediaType`), shown decoded: its frame never offers an offset to read on from. */
	binary?: boolean;
	/**
	 * Summarizes the rest of a long page for the call's request: `page` is the
	 * rest cut to `SUMMARY_READS`, `truncated` whether it was cut. A rejection
	 * leaves the rest unread; one after `signal` aborted is passed on.
	 */
	summarize(input: { page: string; truncated: boolean }): Promise<string>;
	signal?: AbortSignal;
}

/** What the frame shows for one call, the summary of a long page's rest included. */
export async function pageFrame(input: FrameInput): Promise<FrameFacts> {
	const text = escapeFetchedContent(input.content);
	const fromOffset = input.offset < text.length ? text.slice(input.offset) : "";
	// The URL is the call's own, parsed; the reason phrase is Node's for the status, never the server's.
	const url = new URL(input.url).href;
	const mime = shownMediaType(input.mime);
	const facts = { url, preapproved: input.preapproved, status: input.status, reason: statusReason(input.status), mime, total: text.length, offset: input.offset };
	const budget = Math.max(0, FRAME_BUDGET - (url.length + mime.length));
	if (fromOffset.length <= budget) return { ...facts, shown: fromOffset };

	const withSummary = budget > SUMMARY_CHARS;
	const shown = fromOffset.slice(0, withSummary ? budget - SUMMARY_CHARS : budget);
	const at = input.offset + shown.length;
	if (!withSummary) return { ...facts, shown, cut: { at } };

	const rest = fromOffset.slice(shown.length);
	const page = rest.slice(0, SUMMARY_READS);
	const read = page.length;
	let summary: string | undefined;
	try {
		summary = escapeFetchedContent(await input.summarize({ page, truncated: read < rest.length })).slice(0, SUMMARY_CHARS);
	} catch (error) {
		if (input.signal?.aborted) throw error;
	}
	// A summary of all of the rest leaves nothing to read on to; without one, reading on starts where the verbatim text stops.
	const readOn = input.binary ? undefined : summary === undefined ? at : rest.length === read ? undefined : at + read;
	return { ...facts, shown, cut: { at, rest: { length: rest.length, read, summary, readOn } } };
}
