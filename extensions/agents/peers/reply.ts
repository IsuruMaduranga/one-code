/**
 * What the automatic answer to a blocked sender depends on, besides the
 * session's own state (pure, no pi imports): which questions a delivered
 * notification carried, and whether the session's permission gate would
 * refuse a peer send outright. index.ts reads the inputs off pi and passes
 * them in; peer-session.ts acts on the answers.
 */

import { homedir } from "node:os";
import { NOTIFICATION_BATCH_KEY } from "../../lib/notify/notifications.ts";
import { peerAddress } from "../../lib/peers/address.ts";
import { decide, extractSubject, parseRules, type PermissionMode } from "../../lib/rules/matcher.ts";
import { loadPermissionSettings } from "../../lib/rules/settings.ts";

/** The `replyId`s a delivered notification carried: its own, or those of every message merged into it. */
export function deliveredReplyIds(details: Record<string, unknown>): string[] {
	const batch = details[NOTIFICATION_BATCH_KEY];
	const all = Array.isArray(batch) ? batch.map((item) => (item as { details?: Record<string, unknown> }).details ?? {}) : [details];
	return all.map((item) => item.replyId).filter((replyId): replyId is string => typeof replyId === "string");
}

/**
 * Whether the automatic answer to a blocked sender may go out. It passes no
 * prompt and no classifier, so it must not go where the gate would refuse a
 * peer send outright: the gate's own decision (lib/rules/matcher.ts decide)
 * on the deny rules of the session's folder `cwd` and the mode in force,
 * which asks nobody. Where the gate would ask or classify, the answer goes.
 * A failure to read the rules says no.
 */
export function mayReply(to: string, text: string, cwd: string, mode: PermissionMode): boolean {
	try {
		const input = { to: peerAddress(to), message: text };
		const deny = parseRules(loadPermissionSettings(cwd, homedir()).deny);
		return decide({ toolName: "SendMessage", subject: extractSubject("SendMessage", input, cwd), cwd, mode, deny, ask: [], allow: [], peerSend: true }).decision !== "deny";
	} catch {
		return false;
	}
}
