/**
 * The reader half of a question whose sender blocks for the answer (pure fs
 * types, no pi imports): what `<bin> peers ask` (agents/peers/cli.ts) reads
 * from its own inbox and from the asked peer's record to decide that the
 * exchange is over.
 *
 * The writer half is the asked session's (agents/peers/peer-session.ts, the
 * header's "Questions that block"): from the tick that takes the question
 * out of its inbox, its record lists the question's `replyId` under
 * `answering`, until the answer is in the sender's inbox or the turn that
 * received the question has ended. The answer is written first and the id
 * dropped from the record after, so a record written after the question was
 * taken that no longer lists it means no answer is coming.
 */

import type { PeerMessage } from "./mailbox.ts";
import type { PeerRecord } from "./registry.ts";

/** Whether a message in the sender's inbox is the answer to the question sent with `replyId`. */
export function isAnswerTo(message: PeerMessage, replyId: string): boolean {
	return message.inReplyTo === replyId;
}

/**
 * Whether the asked peer finished with the question without answering it:
 * its record was written after `takenAt` (when the sender first saw the
 * question gone from the peer's inbox) and no longer lists `replyId`. Only a
 * session keeps that list; a command-line label that read the question
 * answers when its caller does, so for one this is never true.
 */
export function noAnswerComing(target: PeerRecord, replyId: string, takenAt: number): boolean {
	return target.kind === "session" && target.updatedAt > takenAt && !target.answering?.includes(replyId);
}
