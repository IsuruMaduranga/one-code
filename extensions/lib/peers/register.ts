/**
 * Putting a peer in the registry (pure fs, no pi imports): a session at its
 * start, and a command-line caller under a label.
 *
 * A session sweeps the dead records first, takes a name no live peer holds,
 * writes its record and creates its inbox. Two sessions that start in the
 * same instant can both take one name; each checks after writing, and the one
 * with the larger id takes a longer name (`findLivePeer` gives the name to
 * the smaller id meanwhile).
 */

import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { isPeerName, sessionPeerName } from "./address.ts";
import { createInbox } from "./mailbox.ts";
import { CLI_TTL_MS, type Clock, findLivePeer, holdsName, livePeers, newPeerId, PEER_RECORD_VERSION, type PeerRecord, removeRecord, SESSION_TTL_MS, sweepDeadPeers, systemClock, writeRecord } from "./registry.ts";

export interface SessionIdentity {
	cwd: string;
	sessionId: string;
	pid: number;
	/** A record id to keep (the process registered before, under another conversation); a new one otherwise. */
	id?: string;
	/** The name to keep with that id, while no other live peer holds it. */
	name?: string;
}

const randomDigits = () => randomBytes(4).toString("hex");

/** Register a session and return its record. */
export function registerSession(dir: string, identity: SessionIdentity, clock: Clock = systemClock): PeerRecord {
	sweepDeadPeers(dir, clock);
	const id = identity.id ?? newPeerId();
	const takenBy = (name: string) => livePeers(dir, clock).some((record) => record.name === name && record.id !== id);
	let name = identity.name && !takenBy(identity.name) ? identity.name : sessionPeerName(basename(identity.cwd), identity.sessionId, takenBy, randomDigits);
	const record = (): PeerRecord => ({
		version: PEER_RECORD_VERSION,
		id,
		name,
		kind: "session",
		pid: identity.pid,
		cwd: identity.cwd,
		sessionId: identity.sessionId,
		status: "idle",
		updatedAt: clock.now(),
		ttlMs: SESSION_TTL_MS,
	});
	createInbox(dir, id);
	writeRecord(dir, record());
	// A clash with a session that registered in the same instant: the larger id moves.
	for (let attempt = 0; attempt < 8 && !holdsName(dir, id, name, clock); attempt++) {
		name = sessionPeerName(basename(identity.cwd), identity.sessionId, (candidate) => candidate === name || takenBy(candidate), randomDigits);
		writeRecord(dir, record());
	}
	return record();
}

export type CliRegisterFailure =
	| { kind: "badLabel"; label: string }
	/** A running session holds the label. */
	| { kind: "labelIsSession"; label: string };

export class CliRegisterError extends Error {
	readonly failure: CliRegisterFailure;
	constructor(failure: CliRegisterFailure) {
		super(failure.kind);
		this.failure = failure;
	}
}

/**
 * Register a command-line caller, or refresh its record. With a `label`, the
 * live `cli` record of that name is reused, so mail sent to the label between
 * two commands waits in one inbox. Without one, a new record under a
 * generated name (`<stem>-<four hex digits>`, stem `cli` by default), which
 * the caller removes when it exits.
 */
export function registerCli(dir: string, caller: { label?: string; stem?: string; cwd: string; pid: number }, clock: Clock = systemClock): PeerRecord {
	sweepDeadPeers(dir, clock);
	const live = livePeers(dir, clock);
	let id = newPeerId();
	let name: string;
	if (caller.label !== undefined) {
		if (!isPeerName(caller.label)) throw new CliRegisterError({ kind: "badLabel", label: caller.label });
		const holder = live.find((record) => record.name === caller.label);
		if (holder && holder.kind !== "cli") throw new CliRegisterError({ kind: "labelIsSession", label: caller.label });
		if (holder) id = holder.id;
		name = caller.label;
	} else {
		const stem = caller.stem ?? "cli";
		if (!isPeerName(`${stem}-0000`)) throw new CliRegisterError({ kind: "badLabel", label: stem });
		do name = `${stem}-${randomDigits().slice(0, 4)}`;
		while (live.some((record) => record.name === name));
	}
	const record: PeerRecord = {
		version: PEER_RECORD_VERSION,
		id,
		name,
		kind: "cli",
		pid: caller.pid,
		cwd: caller.cwd,
		status: "idle",
		updatedAt: clock.now(),
		ttlMs: CLI_TTL_MS,
	};
	createInbox(dir, id);
	writeRecord(dir, record);
	// Two commands that register one new label in the same instant each write a record. Each looks again:
	// the name is the smaller id's (`findLivePeer`), and the other takes that record over and removes its own.
	const winner = caller.label !== undefined ? findLivePeer(dir, name, clock) : undefined;
	if (!winner || winner.id === id || winner.kind !== "cli") return record;
	removeRecord(dir, id);
	const shared: PeerRecord = { ...record, id: winner.id };
	writeRecord(dir, shared);
	return shared;
}
