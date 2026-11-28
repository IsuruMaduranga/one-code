/**
 * The peer registry (pure fs, no pi imports): one JSON record per live peer
 * in `<state dir>/peers/<id>.json`. The registry is the disk, so sessions,
 * the command line and the tools of one session share nothing in memory.
 *
 * A record's id is 32 hex digits chosen by its owner and read back only from
 * the FILE NAME, checked against that pattern; the mailbox path is built from
 * it. A peer's name lives inside the record and is only compared, never
 * joined into a path, so a hostile name in a record or in a `to` reaches no
 * file.
 *
 * Liveness: a `session` record is live while its pid is alive and its
 * `updatedAt` is younger than its `ttlMs`. The owner refreshes `updatedAt` on
 * a timer, so a recycled pid (alive, but another program) goes stale without
 * reading another process's start time. A `cli` record belongs to a command
 * that exits between calls, so only its age counts.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeTextAtomic } from "../core/atomic-write.ts";
import { isPeerName } from "./address.ts";

export const PEER_RECORD_VERSION = 1;

/** A session refreshes its record this often, and counts as gone after `SESSION_TTL_MS` without one. */
export const SESSION_REFRESH_MS = 5_000;
export const SESSION_TTL_MS = 20_000;
/** A command-line label keeps its inbox this long after its last `send`, `ask` or `wait`. */
export const CLI_TTL_MS = 10 * 60_000;
/**
 * How long past its `ttlMs` a stale record with a live pid is kept before a
 * sweep removes it and its mail: a suspended machine wakes every process at
 * once, and a session must get its refresh in before another one sweeps it.
 */
export const SWEEP_GRACE_MS = 10 * 60_000;

export type PeerKind = "session" | "cli";
export type PeerStatus = "busy" | "idle";

export interface PeerRecord {
	version: typeof PEER_RECORD_VERSION;
	/** The record's id: its file name without `.json`. */
	id: string;
	name: string;
	kind: PeerKind;
	pid: number;
	cwd: string;
	sessionId?: string;
	status: PeerStatus;
	updatedAt: number;
	ttlMs: number;
	/** The `replyId`s of questions this peer has taken from its inbox and not answered yet. */
	answering?: string[];
	/** True while the session holds incoming mail for its user (the runaway guard). */
	holding?: boolean;
}

const RECORD_ID = /^[a-f0-9]{32}$/;
const RECORD_FILE = /^([a-f0-9]{32})\.json$/;
/** A record is a few hundred bytes; a larger file is not ours to parse. */
const MAX_RECORD_BYTES = 64 * 1024;

export function isRecordId(value: unknown): value is string {
	return typeof value === "string" && RECORD_ID.test(value);
}

export function newPeerId(): string {
	return randomBytes(16).toString("hex");
}

/** The registry folder under the product's state folder. */
export function peersDir(stateDir: string): string {
	return join(stateDir, "peers");
}

/** A peer's own folder (it holds the inbox). `id` must be a record id: this is the one place an id becomes a path. */
export function peerFolder(dir: string, id: string): string {
	if (!isRecordId(id)) throw new Error("Not a peer record id.");
	return join(dir, id);
}

function recordPath(dir: string, id: string): string {
	return `${peerFolder(dir, id)}.json`;
}

/** Whether a process with this pid exists (a pid we may not signal still exists). */
export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface Clock {
	now(): number;
	pidAlive(pid: number): boolean;
}

export const systemClock: Clock = { now: () => Date.now(), pidAlive };

/** Whether a record's owner can take mail now (see the header). */
export function isLive(record: PeerRecord, clock: Clock = systemClock): boolean {
	if (clock.now() - record.updatedAt >= record.ttlMs) return false;
	return record.kind === "cli" || clock.pidAlive(record.pid);
}

/** Whether a sweep may delete a record and its mail: its process is gone, or it is stale past the grace. */
function isSweepable(record: PeerRecord, clock: Clock): boolean {
	if (record.kind === "session" && !clock.pidAlive(record.pid)) return true;
	return clock.now() - record.updatedAt >= record.ttlMs + SWEEP_GRACE_MS;
}

function parseRecord(id: string, raw: string): PeerRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const r = value as Record<string, unknown>;
	if (r.version !== PEER_RECORD_VERSION || r.id !== id || !isPeerName(r.name)) return undefined;
	if (r.kind !== "session" && r.kind !== "cli") return undefined;
	if (r.status !== "busy" && r.status !== "idle") return undefined;
	if (!Number.isInteger(r.pid) || !Number.isFinite(r.updatedAt) || !Number.isFinite(r.ttlMs) || typeof r.cwd !== "string") return undefined;
	const answering = Array.isArray(r.answering) ? r.answering.filter((item): item is string => typeof item === "string") : undefined;
	return {
		version: PEER_RECORD_VERSION,
		id,
		name: r.name,
		kind: r.kind,
		pid: r.pid as number,
		cwd: r.cwd,
		...(typeof r.sessionId === "string" ? { sessionId: r.sessionId } : {}),
		status: r.status,
		updatedAt: r.updatedAt as number,
		ttlMs: r.ttlMs as number,
		...(answering && answering.length > 0 ? { answering } : {}),
		...(r.holding === true ? { holding: true } : {}),
	};
}

/** One record by id, or undefined when it is missing, too large or not a record of this version. */
export function readRecord(dir: string, id: string): PeerRecord | undefined {
	if (!isRecordId(id)) return undefined;
	try {
		const path = recordPath(dir, id);
		if (statSync(path).size > MAX_RECORD_BYTES) return undefined;
		return parseRecord(id, readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

/** Every readable record, live or not, in id order. */
export function readRecords(dir: string): PeerRecord[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const records: PeerRecord[] = [];
	for (const name of names.sort()) {
		const id = RECORD_FILE.exec(name)?.[1];
		const record = id ? readRecord(dir, id) : undefined;
		if (record) records.push(record);
	}
	return records;
}

export function livePeers(dir: string, clock: Clock = systemClock): PeerRecord[] {
	return readRecords(dir).filter((record) => isLive(record, clock));
}

/**
 * The live peer a name addresses. Two sessions that registered one name in
 * the same instant both see the clash, and the one with the larger id takes
 * another name (`holdsName`); until it has, the smaller id is the name's.
 */
export function findLivePeer(dir: string, name: string, clock: Clock = systemClock): PeerRecord | undefined {
	return livePeers(dir, clock).find((record) => record.name === name);
}

/** Whether record `id` is the one `findLivePeer` returns for its name. */
export function holdsName(dir: string, id: string, name: string, clock: Clock = systemClock): boolean {
	return findLivePeer(dir, name, clock)?.id === id;
}

/** Write a record under a temporary name and rename it into place: a reader never sees half of one. */
export function writeRecord(dir: string, record: PeerRecord): void {
	// The registry folder is the user's alone; the atomic write would create it with the default mode.
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeTextAtomic(recordPath(dir, record.id), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** Delete a record and its folder (its inbox and any mail in it). Missing files are fine. */
export function removeRecord(dir: string, id: string): void {
	if (!isRecordId(id)) return;
	rmSync(recordPath(dir, id), { force: true });
	rmSync(peerFolder(dir, id), { recursive: true, force: true });
}

/** Remove the records nobody owns any more, with their mail. Returns how many went. */
export function sweepDeadPeers(dir: string, clock: Clock = systemClock): number {
	let swept = 0;
	for (const record of readRecords(dir)) {
		if (!isSweepable(record, clock)) continue;
		removeRecord(dir, record.id);
		swept++;
	}
	return swept;
}
