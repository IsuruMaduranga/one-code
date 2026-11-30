/**
 * One session's side of peer messaging (pure: the registry and mailbox on
 * disk, no pi imports). It registers the session, keeps its record fresh,
 * takes mail out of the inbox and hands it to the host, sends for the
 * session's tools, and answers the questions of senders that block.
 *
 * The host (index.ts) calls `tick()` on one timer and reports the turn's
 * events; everything here is synchronous and small.
 *
 * **The runaway guard.** Two sessions can answer each other without end, and
 * nobody has to be watching. So the session counts the times it handed peer
 * mail to its model since the user last typed, and after `RUNAWAY_LIMIT` it
 * takes no more: new mail stays in the inbox, the record says `holding`, and
 * the host shows the user what waits. The user's next message resets the
 * count. Every hand-over counts, a message steered into a running turn too:
 * two sessions that keep steering each other never end a turn, so counting
 * only the turns that mail starts would miss that loop. The limit is twenty:
 * well above a real exchange between two inputs from the user (a question,
 * some clarifications, a result), and low enough that an unattended loop
 * costs at most twenty model rounds per session.
 *
 * **Questions that block.** A message with a `replyId` comes from a sender
 * that waits for the answer (`<bin> peers ask`). The record lists the id
 * under `answering` from the tick that claimed the message, written before
 * anything else happens, until the answer is in the sender's inbox or the
 * turn that received the question has ended. The sender reads "claimed, and
 * no longer listed, and no answer" as "finished its turn without replying",
 * which is only sound in that order: the answer is written first, the id is
 * dropped from the record after (the sender's reading: lib/peers/ask.ts).
 * The first `SendMessage` to the sender carries the answer; when the turn
 * ends without one, the turn's final text goes out as the answer. That
 * automatic answer passes no permission prompt,
 * so it never overrides a decision already made: it is not sent when the
 * model's own send to that peer was refused or failed in the turn, nor when
 * the host says the session's gate would refuse such a send outright. The
 * question is then closed unanswered.
 */

import { type Clock, livePeers, type PeerRecord, removeRecord, SESSION_REFRESH_MS, systemClock, writeRecord } from "../../lib/peers/registry.ts";
import { claimMessages, createInbox, peekLatestMessage, type PeerMessage, PeerSendError, sendPeerMessage, waitingCount } from "../../lib/peers/mailbox.ts";
import { registerSession, type SessionIdentity } from "../../lib/peers/register.ts";
import type { SessionSendFailure } from "../../lib/peers/text.ts";

/** Hand-overs of peer mail to the model between two inputs from the user (see the header). */
export const RUNAWAY_LIMIT = 20;

export interface PeerSessionHost {
	/** Put a message in the conversation. `busy`: a turn is running, so it is steered into it. */
	deliver(message: PeerMessage, busy: boolean): void;
	/** Mail is waiting behind the runaway guard: tell the user. Called when the number waiting changes. */
	held(waiting: number, latest: PeerMessage | undefined): void;
}

export type PeerSendOutcome =
	| { ok: true; recipient: PeerRecord; answered: boolean }
	| { ok: false; failure: SessionSendFailure };

interface Question {
	from: string;
	/** The question reached the conversation: the turn that ends next owes its answer. */
	delivered: boolean;
	/** A send the model made to the asker was refused or failed since: no automatic answer. */
	refused?: boolean;
}

export class PeerSession {
	private record: PeerRecord;
	private busy = false;
	private handed = 0;
	private holding = false;
	private heldShown = 0;
	private closed = false;
	/** Questions taken from the inbox and not answered yet, by `replyId`, oldest first. */
	private readonly questions = new Map<string, Question>();

	constructor(
		private readonly dir: string,
		identity: SessionIdentity,
		private readonly host: PeerSessionHost,
		private readonly clock: Clock = systemClock,
	) {
		this.record = registerSession(dir, identity, clock);
	}

	get id(): string {
		return this.record.id;
	}

	get name(): string {
		return this.record.name;
	}

	/** Write the record; nothing once closed, so a replaced session never revives the record its successor took over. */
	private write(): void {
		if (this.closed) return;
		const answering = [...this.questions.keys()];
		this.record = {
			...this.record,
			status: this.busy ? "busy" : "idle",
			updatedAt: this.clock.now(),
			answering: answering.length > 0 ? answering : undefined,
			holding: this.holding || undefined,
		};
		try {
			writeRecord(this.dir, this.record);
		} catch {
			// A full disk or a removed state folder: the next tick tries again, and the record goes stale meanwhile.
		}
	}

	/** One round of the timer: refresh the record when due, then take or hold the waiting mail. */
	tick(): void {
		if (this.closed) return;
		let dirty = false;
		if (this.clock.now() - this.record.updatedAt >= SESSION_REFRESH_MS) {
			// A sweep after a long suspension may have removed the folder with the record.
			try {
				createInbox(this.dir, this.record.id);
			} catch {
				// As in write().
			}
			dirty = true;
		}
		const waiting = waitingCount(this.dir, this.record.id);
		if (waiting > 0 && this.handed >= RUNAWAY_LIMIT) {
			if (!this.holding) {
				this.holding = true;
				dirty = true;
			}
			if (waiting !== this.heldShown) {
				this.heldShown = waiting;
				this.host.held(waiting, peekLatestMessage(this.dir, this.record.id));
			}
		} else if (waiting > 0) {
			const messages = claimMessages(this.dir, this.record.id);
			for (const message of messages) {
				if (message.replyId && !this.questions.has(message.replyId)) this.questions.set(message.replyId, { from: message.from, delivered: false });
			}
			// Before any delivery: a blocked sender reads the record to learn its question was taken.
			if (dirty || messages.some((message) => message.replyId)) this.write();
			dirty = false;
			if (messages.length > 0) this.handed++;
			for (const message of messages) this.host.deliver(message, this.busy);
		}
		if (dirty) this.write();
	}

	/** A turn started or ended. */
	setBusy(busy: boolean): void {
		if (this.busy === busy) return;
		this.busy = busy;
		this.write();
	}

	/** The user typed: the guard's count starts over, and held mail comes in at the next tick. */
	userInput(): void {
		this.handed = 0;
		this.heldShown = 0;
		if (!this.holding) return;
		this.holding = false;
		this.write();
	}

	/** These questions reached the conversation. */
	delivered(replyIds: readonly string[]): void {
		for (const replyId of replyIds) {
			const question = this.questions.get(replyId);
			if (question) question.delivered = true;
		}
	}

	/** A `SendMessage` the model made to this peer ended in an error (the gate refused it, or it failed): its open questions get no automatic answer. */
	sendRefused(to: string): void {
		for (const question of this.questions.values()) if (question.from === to) question.refused = true;
	}

	/**
	 * Send for the session's model. The oldest open question from that peer
	 * that reached the conversation, if any, gets this as its answer: a
	 * question the model has not read yet cannot be what it answers.
	 */
	send(to: string, text: string): PeerSendOutcome {
		if (to === this.record.name) return { ok: false, failure: { kind: "self", name: to } };
		const replyId = [...this.questions].find(([, question]) => question.from === to && question.delivered)?.[0];
		try {
			const { recipient } = sendPeerMessage(this.dir, { from: this.record.name, to, text, ...(replyId ? { inReplyTo: replyId } : {}) }, this.clock);
			if (replyId) {
				this.questions.delete(replyId);
				this.write();
			}
			return { ok: true, recipient, answered: replyId !== undefined };
		} catch (error) {
			if (error instanceof PeerSendError) return { ok: false, failure: error.failure };
			throw error;
		}
	}

	/**
	 * The turn ended. Every question it received and did not answer gets
	 * `finalText` as its answer. The question is closed unanswered, which its
	 * sender reads as such, when there is no text (an interrupted or failed
	 * turn), when the model's own send to the asker was refused in the turn, or
	 * when `mayReply` says the session may not send to that peer.
	 */
	turnEnded(finalText: string | undefined, mayReply: (to: string, text: string) => boolean = () => true): void {
		let changed = false;
		for (const [replyId, question] of [...this.questions]) {
			if (!question.delivered) continue;
			if (finalText?.trim() && !question.refused && mayReply(question.from, finalText)) {
				try {
					sendPeerMessage(this.dir, { from: this.record.name, to: question.from, text: finalText, inReplyTo: replyId }, this.clock);
				} catch {
					// The sender left, or the text is over the cap: it reads the closed question as unanswered.
				}
			}
			this.questions.delete(replyId);
			changed = true;
		}
		if (changed) this.write();
	}

	/** This session's name and the other live peers, by name. */
	list(): { self: string; peers: PeerRecord[] } {
		const peers = livePeers(this.dir, this.clock).filter((record) => record.id !== this.record.id);
		return { self: this.record.name, peers: peers.sort((a, b) => a.name.localeCompare(b.name)) };
	}

	/** Stop. `remove` deletes the record and the inbox (the process is ending); without it the next conversation of this process takes them over. */
	close(remove: boolean): void {
		this.closed = true;
		if (!remove) return;
		try {
			removeRecord(this.dir, this.record.id);
		} catch {
			// Nothing to do at exit; the next session's sweep removes a dead record.
		}
	}
}
