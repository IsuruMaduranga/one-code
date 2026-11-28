/**
 * The frame a message from a peer arrives in: a third typed frame beside
 * `<task-notification>` and `<agent-message>` (notifications.ts), with words
 * of its own. The `<agent-message>` guard says its sender is an agent inside
 * this session, which is false for a peer, so nothing of it is reused.
 *
 *     <opener>
 *     <peer-message from="peer:<name>">
 *     <body>
 *     </peer-message>
 *
 *     <guard><mid-turn hint><reply hint><ask hint>
 *
 * `from` is the sender's full address, so the reply is "copy `from` as `to`"
 * and the permission gate sees the `peer:` prefix on that reply. The opener,
 * the guard and the hints are the profile's (`PeersText.message`). The frame
 * passes through the notifier's send-time framing untouched, like an agent
 * message.
 *
 * Nothing verifies a peer's message, so the body cannot close the frame or
 * open one of the harness's own: the `<` of such a tag is escaped.
 */

import { escapeRegExp, memoOn } from "../core/text-spans.ts";
import { peerAddress } from "../peers/address.ts";
import type { PeersText } from "../peers/text.ts";
import { requireText } from "../profile/profile.ts";

export interface PeerMessageFields {
	/** The sender's peer name (without the prefix). */
	from: string;
	body: string;
	/** Delivered while the receiving session is mid-turn. */
	midTurn?: boolean;
	/** The sender blocks until it gets an answer. */
	awaitsReply?: boolean;
}

const HARNESS_TAG = /<(?=\s*\/?\s*(?:peer-message|agent-message|task-notification|system-reminder)\b)/gi;

/** A peer's text with the harness's own tags made inert. */
export function inertPeerBody(body: string): string {
	return body.replace(HARNESS_TAG, "&lt;");
}

const words = (): PeersText["message"] => requireText("peers").message;

/** A peer message as the model reads it. */
export function peerMessage(fields: PeerMessageFields): string {
	const w = words();
	const from = peerAddress(fields.from).replace(/"/g, "&quot;");
	const hints = `${fields.midTurn ? w.midTurnHint : ""}${w.replyHint}${fields.awaitsReply ? w.askHint : ""}`;
	return `${fields.midTurn ? w.openerMidTurn : w.opener}\n<peer-message from="${from}">\n${inertPeerBody(fields.body)}\n</peer-message>\n\n${w.guard}${hints}`;
}

const optional = (text: string): string => (text ? `(?:${escapeRegExp(text)})?` : "");

/** The pattern that reads the frame back, built from the words that build it. */
const framePattern = memoOn(
	(w: PeersText["message"]) =>
		new RegExp(
			`(?:${escapeRegExp(w.openerMidTurn)}|${escapeRegExp(w.opener)})\\n<peer-message from="([^"]*)">\\n([\\s\\S]*?)\\n</peer-message>\\n\\n${escapeRegExp(w.guard)}${optional(w.midTurnHint)}${optional(w.replyHint)}${optional(w.askHint)}`,
			"g",
		),
);

/** One part of a peer notification's wire text, for display. */
export type PeerMessageFrame = { kind: "peer-message"; from: string; body: string } | { kind: "text"; text: string };

/**
 * Split a peer notification's wire text (one frame, or several that arrived
 * together) into its messages. The opener, the guard and the hints are for
 * the model only and dropped; anything outside a frame is loose text.
 */
export function parsePeerMessages(wire: string): PeerMessageFrame[] {
	const frames: PeerMessageFrame[] = [];
	let last = 0;
	for (const match of wire.matchAll(framePattern(words()))) {
		const gap = wire.slice(last, match.index).trim();
		if (gap) frames.push({ kind: "text", text: gap });
		frames.push({ kind: "peer-message", from: match[1], body: match[2] });
		last = match.index + match[0].length;
	}
	const tail = wire.slice(last).trim();
	if (tail) frames.push({ kind: "text", text: tail });
	return frames;
}
