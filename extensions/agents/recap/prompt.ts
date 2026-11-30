/**
 * Pure pieces of Claude Code's "while you were away" recap (the ※ line CC shows
 * when you come back after stepping away). The prompt text is the profile's
 * (text.ts); the display format matches CC's away_summary render
 * (dim, led by the ※ reference mark). The session-memory block CC optionally
 * prepends is omitted here (kept decoupled from One Code's memory extension).
 */

import { trimToTurnBoundary } from "../../lib/side-calls/side-call.ts";

/** CC's REFERENCE_MARK (figures.ts) — the away-summary/recap marker. */
export const REFERENCE_MARK = "※";

/**
 * Recap only needs recent context; CC truncates to the last 30 messages to
 * avoid "prompt too long" on large sessions (≈15 exchanges — plenty for
 * "where we left off").
 */
export const RECENT_MESSAGE_WINDOW = 30;

/** The transcript text after the ※ mark, matching CC's shipped "recap: …" line. */
export function recapLine(content: string): string {
	return `recap: ${content.trim()}`;
}

/**
 * The last `window` messages can start in the middle of a tool batch. Drop
 * results whose calls fell outside the window and keep an opening summary.
 */
export function recentForRecap<T extends { role: string }>(messages: readonly T[], window = RECENT_MESSAGE_WINDOW): T[] {
	return trimToTurnBoundary(messages.slice(-window));
}
