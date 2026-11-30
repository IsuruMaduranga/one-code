/**
 * A peer's mailbox (pure fs, no pi imports): `<peers>/<id>/inbox/`, one JSON
 * file per message.
 *
 * - A sender writes the file under a temporary name and renames it, so a
 *   reader never sees half a message and two senders never share a file.
 * - A reader claims a file by renaming it before it reads it, so two readers
 *   never deliver one message; the loser's rename fails and it moves on.
 * - A message over the size cap fails loud at the sender. The reader also
 *   refuses to parse a file larger than any capped message could be.
 *
 * Delivery is at most once: a reader that dies between the claim and the
 * delivery loses that message with its claim file, which the sweep of the
 * dead record removes.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPeerName } from "./address.ts";
import { type Clock, findLivePeer, livePeers, type PeerRecord, peerFolder, systemClock } from "./registry.ts";

export const PEER_MESSAGE_VERSION = 1;

/** The most text one message carries, in UTF-8 bytes. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
/** JSON escapes a character to at most six bytes; a larger file is no capped message. */
const MAX_FILE_BYTES = 6 * MAX_MESSAGE_BYTES + 4096;

export interface PeerMessage {
	version: typeof PEER_MESSAGE_VERSION;
	id: string;
	/** The sender's peer name, as it gave it: nothing verifies it. */
	from: string;
	/** The recipient's peer name. */
	to: string;
	text: string;
	sentAt: number;
	/** Set by a sender that waits for the answer: the reply carries it back as `inReplyTo`. */
	replyId?: string;
	/** The `replyId` of the question this message answers. */
	inReplyTo?: string;
}

const MESSAGE_FILE = /^\d{15}-\d{16}-[a-f0-9]{16}\.json$/;

/**
 * What a message's file name starts with, so an inbox sorted by name is in
 * arrival order: the send time in milliseconds, then this process's own
 * clock in microseconds. The second part orders the messages one process
 * sends within a millisecond; between two processes that close, either
 * order is right.
 */
function fileStamp(sentAt: number): string {
	const micros = Math.floor((performance.timeOrigin + performance.now()) * 1000);
	return `${String(Math.max(0, Math.floor(sentAt))).padStart(15, "0")}-${String(micros).padStart(16, "0")}`;
}
const MESSAGE_ID = /^[a-f0-9]{16}$/;

export function inboxDir(dir: string, id: string): string {
	return join(peerFolder(dir, id), "inbox");
}

/** Create a peer's inbox. Only its owner does: a sender never creates one, so a removed peer's folder stays removed. */
export function createInbox(dir: string, id: string): void {
	mkdirSync(inboxDir(dir, id), { recursive: true, mode: 0o700 });
}

export type PeerSendFailure =
	/** No live peer has the name; `live` are the names that do exist, the sender's own left out. */
	| { kind: "notLive"; name: string; live: string[] }
	| { kind: "tooLarge"; bytes: number; max: number }
	| { kind: "empty" }
	/** The peer is live but its inbox could not be written. */
	| { kind: "writeFailed"; name: string; osMessage: string };

export class PeerSendError extends Error {
	readonly failure: PeerSendFailure;
	constructor(failure: PeerSendFailure) {
		super(failure.kind);
		this.failure = failure;
	}
}

export interface OutgoingMessage {
	from: string;
	/** The recipient's peer name, looked up in the registry. */
	to: string;
	text: string;
	replyId?: string;
	inReplyTo?: string;
}

export interface SentMessage {
	message: PeerMessage;
	/** The recipient's record as the send found it. */
	recipient: PeerRecord;
}

/**
 * Put a message in a live peer's inbox. Throws `PeerSendError` with the
 * reason when the text is empty or over the cap, when no live peer has the
 * name, or when the write fails.
 */
export function sendPeerMessage(dir: string, outgoing: OutgoingMessage, clock: Clock = systemClock): SentMessage {
	if (!outgoing.text.trim()) throw new PeerSendError({ kind: "empty" });
	const bytes = Buffer.byteLength(outgoing.text, "utf-8");
	if (bytes > MAX_MESSAGE_BYTES) throw new PeerSendError({ kind: "tooLarge", bytes, max: MAX_MESSAGE_BYTES });
	const recipient = findLivePeer(dir, outgoing.to, clock);
	if (!recipient) throw new PeerSendError({ kind: "notLive", name: outgoing.to, live: liveNames(dir, clock, outgoing.from) });
	const sentAt = clock.now();
	const message: PeerMessage = {
		version: PEER_MESSAGE_VERSION,
		id: randomBytes(8).toString("hex"),
		from: outgoing.from,
		to: recipient.name,
		text: outgoing.text,
		sentAt,
		...(outgoing.replyId ? { replyId: outgoing.replyId } : {}),
		...(outgoing.inReplyTo ? { inReplyTo: outgoing.inReplyTo } : {}),
	};
	const inbox = inboxDir(dir, recipient.id);
	const file = `${fileStamp(sentAt)}-${message.id}.json`;
	const tmp = join(inbox, `.tmp-${message.id}`);
	try {
		writeFileSync(tmp, JSON.stringify(message), { mode: 0o600 });
		renameSync(tmp, join(inbox, file));
	} catch (error) {
		rmSync(tmp, { force: true });
		// The inbox went between the lookup and the write: the peer has just left.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PeerSendError({ kind: "notLive", name: outgoing.to, live: liveNames(dir, clock, outgoing.from).filter((name) => name !== recipient.name) });
		throw new PeerSendError({ kind: "writeFailed", name: recipient.name, osMessage: (error as Error).message });
	}
	return { message, recipient };
}

/** The names live peers hold, each once, without the sender's own: the names to try instead. */
function liveNames(dir: string, clock: Clock, from: string): string[] {
	return [...new Set(livePeers(dir, clock).map((record) => record.name))].filter((name) => name !== from).sort();
}

function safeReaddir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

/** The message files waiting in an inbox, oldest first. */
function waitingFiles(dir: string, id: string): string[] {
	return safeReaddir(inboxDir(dir, id))
		.filter((name) => MESSAGE_FILE.test(name))
		.sort();
}

/** How many messages wait unread in a peer's inbox. */
export function waitingCount(dir: string, id: string): number {
	return waitingFiles(dir, id).length;
}

/** The file of a sent message that still waits unread in the recipient's inbox. */
function waitingFile(dir: string, recipientId: string, messageId: string): string | undefined {
	return MESSAGE_ID.test(messageId) ? waitingFiles(dir, recipientId).find((name) => name.endsWith(`-${messageId}.json`)) : undefined;
}

/** Whether a sent message still waits unread in the recipient's inbox. */
export function isWaiting(dir: string, recipientId: string, messageId: string): boolean {
	return waitingFile(dir, recipientId, messageId) !== undefined;
}

function parseMessage(raw: string): PeerMessage | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const m = value as Record<string, unknown>;
	if (m.version !== PEER_MESSAGE_VERSION || typeof m.id !== "string" || typeof m.text !== "string" || typeof m.to !== "string") return undefined;
	if (!isPeerName(m.from) || !Number.isFinite(m.sentAt)) return undefined;
	if (Buffer.byteLength(m.text, "utf-8") > MAX_MESSAGE_BYTES) return undefined;
	return {
		version: PEER_MESSAGE_VERSION,
		id: m.id,
		from: m.from,
		to: m.to,
		text: m.text,
		sentAt: m.sentAt as number,
		...(typeof m.replyId === "string" && m.replyId ? { replyId: m.replyId } : {}),
		...(typeof m.inReplyTo === "string" && m.inReplyTo ? { inReplyTo: m.inReplyTo } : {}),
	};
}

/** A message file's message: undefined when it is too large to be one, unreadable, or no message of this version. */
function readMessageFile(path: string): PeerMessage | undefined {
	try {
		if (statSync(path).size > MAX_FILE_BYTES) return undefined;
		return parseMessage(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

/** Take a waiting file by renaming it to a claim name; the claim's path, or undefined when another reader took it first. */
function renameToClaim(inbox: string, name: string): string | undefined {
	const claimed = join(inbox, `.claim-${randomBytes(6).toString("hex")}-${name}`);
	try {
		renameSync(join(inbox, name), claimed);
		return claimed;
	} catch {
		return undefined;
	}
}

/**
 * Delete a claim; false when it is gone. On Windows two readers can both
 * rename one waiting file, and the later rename moves the earlier reader's
 * claim away, so a reader keeps the message only when its own claim name
 * still exists to delete. This narrows the race there and does not close it:
 * two readers of one inbox can still, rarely, both keep a message on Windows.
 */
function removeClaim(claimed: string): boolean {
	try {
		rmSync(claimed);
		return true;
	} catch (error) {
		// Any other failure (a locked file) leaves a stray claim file that no scan reads,
		// and the message is still this reader's: throwing here lost the messages already
		// taken in the same scan.
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/** Claim one waiting file: rename it, read it, delete it. Undefined when another reader took it, or it is no message. */
function claimFile(inbox: string, name: string): PeerMessage | undefined {
	const claimed = renameToClaim(inbox, name);
	if (!claimed) return undefined;
	const message = readMessageFile(claimed);
	return removeClaim(claimed) ? message : undefined;
}

/**
 * Take every waiting message out of a peer's inbox, oldest first. Each file
 * is claimed before it is read, so a second reader of the same inbox gets
 * only what this one did not. A file that is no message of this version is
 * dropped.
 */
export function claimMessages(dir: string, id: string): PeerMessage[] {
	const inbox = inboxDir(dir, id);
	const messages: PeerMessage[] = [];
	for (const name of waitingFiles(dir, id)) {
		const message = claimFile(inbox, name);
		if (message) messages.push(message);
	}
	return messages;
}

/** Read the newest valid waiting message for the held-mail notice, leaving the inbox untouched. */
export function peekLatestMessage(dir: string, id: string): PeerMessage | undefined {
	const inbox = inboxDir(dir, id);
	const names = waitingFiles(dir, id);
	for (let i = names.length - 1; i >= 0; i--) {
		const message = readMessageFile(join(inbox, names[i]));
		if (message) return message;
	}
	return undefined;
}

/** Take back a message nobody has read yet. False when a reader already claimed it. */
export function withdrawMessage(dir: string, recipientId: string, messageId: string): boolean {
	const name = waitingFile(dir, recipientId, messageId);
	const claimed = name ? renameToClaim(inboxDir(dir, recipientId), name) : undefined;
	return claimed !== undefined && removeClaim(claimed);
}
