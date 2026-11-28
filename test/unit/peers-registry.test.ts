/**
 * The peer registry (lib/peers/): who counts as live, how a name is picked
 * and looked up, and what a sweep removes. A name is only ever compared with
 * the names in the registry, so a hostile one reaches no file.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPeerAddress, isPeerName, isPeerSend, peerAddress, peerNameOf, sessionPeerName } from "../../extensions/lib/peers/address.ts";
import { createInbox, inboxDir, sendPeerMessage, waitingCount } from "../../extensions/lib/peers/mailbox.ts";
import { CliRegisterError, registerCli, registerSession } from "../../extensions/lib/peers/register.ts";
import {
	CLI_TTL_MS,
	type Clock,
	findLivePeer,
	isLive,
	livePeers,
	newPeerId,
	PEER_RECORD_VERSION,
	type PeerRecord,
	peerFolder,
	readRecords,
	SESSION_TTL_MS,
	SWEEP_GRACE_MS,
	sweepDeadPeers,
	systemClock,
	writeRecord,
} from "../../extensions/lib/peers/registry.ts";

let dir: string;
let now: number;
let alive: Set<number>;
const clock: Clock = { now: () => now, pidAlive: (pid) => alive.has(pid) };

beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "peers-registry-")), "peers");
	now = 1_000_000;
	alive = new Set([100, 200, 300]);
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

const record = (fields: Partial<PeerRecord> = {}): PeerRecord => ({
	version: PEER_RECORD_VERSION,
	id: newPeerId(),
	name: "alpha-1a",
	kind: "session",
	pid: 100,
	cwd: "/work/alpha",
	status: "idle",
	updatedAt: now,
	ttlMs: SESSION_TTL_MS,
	...fields,
});

describe("a peer's address", () => {
	it("is the literal prefix and nothing looser", () => {
		expect(isPeerAddress("peer:alpha-1a")).toBe(true);
		expect(peerNameOf("peer:alpha-1a")).toBe("alpha-1a");
		expect(peerAddress("alpha-1a")).toBe("peer:alpha-1a");
		for (const to of [" peer:alpha", "Peer:alpha", "peers:alpha", "alpha", "", undefined, 7, { to: "peer:x" }]) expect(isPeerAddress(to)).toBe(false);
	});

	it("marks a SendMessage call as a peer send from its own `to`", () => {
		expect(isPeerSend("SendMessage", { to: "peer:alpha", message: "hi" })).toBe(true);
		expect(isPeerSend("SendMessage", { to: "worker", message: "tell peer:alpha" })).toBe(false);
		expect(isPeerSend("SendMessage", { to: ["peer:alpha"] })).toBe(false);
		expect(isPeerSend("SendMessage", undefined)).toBe(false);
		expect(isPeerSend("bash", { to: "peer:alpha" })).toBe(false);
	});

	it("accepts only plain names", () => {
		for (const name of ["alpha", "alpha-1a", "a.b_c-9", "9lives"]) expect(isPeerName(name)).toBe(true);
		for (const name of ["", "-alpha", "../alpha", "a/b", "a b", 'a"b', "a\nb", "x".repeat(65), 3]) expect(isPeerName(name)).toBe(false);
	});

	it("names a session after its folder and the last two digits of its id, with more while the name is taken", () => {
		const taken = new Set<string>();
		const pick = (folder: string, id: string) => sessionPeerName(folder, id, (name) => taken.has(name), () => "feedbeef");
		expect(pick("pincer-agent", "01a22287-7154-7511-B046-ced2760858CA")).toBe("pincer-agent-ca");
		taken.add("pincer-agent-ca");
		expect(pick("pincer-agent", "01a22287-7154-7511-b046-ced2760858ca")).toBe("pincer-agent-8ca");
		// Two time-ordered ids of the same moment differ in their tails, not their heads.
		expect(pick("pincer-agent", "01a22287-7154-7511-b046-0000000000f3")).toBe("pincer-agent-f3");
		expect(pick("My Project (v2)!", "ab12")).toBe("My-Project-v2-12");
		expect(pick("…", "zz")).toBe("session-feedbeef");
		expect(isPeerName(pick("x".repeat(200), "ab12"))).toBe(true);
	});
});

describe("liveness", () => {
	it("needs a live pid and a fresh record", () => {
		expect(isLive(record(), clock)).toBe(true);
		expect(isLive(record({ pid: 999 }), clock)).toBe(false);
		expect(isLive(record({ updatedAt: now - SESSION_TTL_MS }), clock)).toBe(false);
	});

	it("drops a recycled pid: the process exists, but nothing refreshes the record", () => {
		const stale = record({ pid: 200 });
		writeRecord(dir, stale);
		now += SESSION_TTL_MS + 1;
		expect(clock.pidAlive(200)).toBe(true);
		expect(livePeers(dir, clock)).toEqual([]);
		expect(findLivePeer(dir, stale.name, clock)).toBeUndefined();
	});

	it("reads a real pid through the system clock: this process lives, a pid that cannot be one does not", () => {
		expect(systemClock.pidAlive(process.pid)).toBe(true);
		for (const pid of [0, -1, 1.5, Number.NaN]) expect(systemClock.pidAlive(pid)).toBe(false);
	});

	it("counts a command-line label by its age alone", () => {
		const label = record({ kind: "cli", pid: 999, ttlMs: CLI_TTL_MS, name: "claude" });
		expect(isLive(label, clock)).toBe(true);
		now += CLI_TTL_MS;
		expect(isLive(label, clock)).toBe(false);
	});

	it("does not send to a dead peer, and names the live ones", () => {
		writeRecord(dir, record({ name: "gone-aa", pid: 999 }));
		registerSession(dir, { cwd: "/work/beta", sessionId: "b0", pid: 200 }, clock);
		expect(() => sendPeerMessage(dir, { from: "x", to: "gone-aa", text: "hi" }, clock)).toThrowError(
			expect.objectContaining({ failure: { kind: "notLive", name: "gone-aa", live: ["beta-b0"] } }),
		);
	});
});

describe("records on disk", () => {
	it("ignores a file that is no record: a hostile name, an id that is not its file's, another version, junk", () => {
		mkdirSync(dir, { recursive: true });
		const write = (file: string, value: unknown) => writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
		const good = record();
		writeRecord(dir, good);
		const id = newPeerId();
		write(`${newPeerId()}.json`, { ...record(), name: "../../etc/passwd" });
		write(`${id}.json`, { ...record({ id: newPeerId() }) });
		write(`${newPeerId()}.json`, { ...record(), version: 2 });
		write(`${newPeerId()}.json`, "{not json");
		write("../outside.json", { ...record() });
		write("notes.json", { ...record() });
		expect(readRecords(dir).map((r) => r.id)).toEqual([good.id]);
	});

	it("never builds a path from anything but a record id", () => {
		for (const id of ["../x", "x/../../y", "", "ABCDEF".repeat(6), `${"a".repeat(32)}/..`]) expect(() => peerFolder(dir, id)).toThrow();
		expect(() => inboxDir(dir, "../../etc")).toThrow();
	});

	it("looks a hostile name up without touching a file", () => {
		registerSession(dir, { cwd: "/work/alpha", sessionId: "a1", pid: 100 }, clock);
		const before = readdirSync(dir).sort();
		for (const to of ["../../etc/passwd", "alpha-a1/../x", "/abs", "a\0b", ""]) {
			expect(findLivePeer(dir, to, clock)).toBeUndefined();
			expect(() => sendPeerMessage(dir, { from: "x", to, text: "hi" }, clock)).toThrowError(expect.objectContaining({ failure: expect.objectContaining({ kind: "notLive" }) }));
		}
		expect(readdirSync(dir).sort()).toEqual(before);
		expect(existsSync(join(dir, "..", "etc"))).toBe(false);
	});
});

describe("a sweep", () => {
	it("removes a dead session with its mail, and keeps a stale one whose pid lives until the grace has passed", () => {
		const dead = registerSession(dir, { cwd: "/work/dead", sessionId: "d0", pid: 300 }, clock);
		const asleep = registerSession(dir, { cwd: "/work/asleep", sessionId: "a0", pid: 200 }, clock);
		sendPeerMessage(dir, { from: "x", to: dead.name, text: "lost" }, clock);
		alive.delete(300);
		now += SESSION_TTL_MS + 1;
		expect(sweepDeadPeers(dir, clock)).toBe(1);
		expect(existsSync(peerFolder(dir, dead.id))).toBe(false);
		expect(readRecords(dir).map((r) => r.id)).toEqual([asleep.id]);
		now += SWEEP_GRACE_MS;
		expect(sweepDeadPeers(dir, clock)).toBe(1);
		expect(readRecords(dir)).toEqual([]);
	});
});

describe("registering", () => {
	it("gives two sessions of one folder different names, and a clash to the smaller id", () => {
		const first = registerSession(dir, { cwd: "/work/alpha", sessionId: "aa3a", pid: 100 }, clock);
		const second = registerSession(dir, { cwd: "/other/alpha", sessionId: "bb3a", pid: 200 }, clock);
		expect([first.name, second.name]).toEqual(["alpha-3a", "alpha-b3a"]);
		// Two records that took one name in the same instant: the lookup answers the smaller id.
		const [low, high] = [newPeerId(), newPeerId()].sort();
		writeRecord(dir, record({ id: high, name: "twin-00", pid: 100 }));
		writeRecord(dir, record({ id: low, name: "twin-00", pid: 200 }));
		expect(findLivePeer(dir, "twin-00", clock)?.id).toBe(low);
	});

	it("keeps a process's id and name for its next conversation", () => {
		const first = registerSession(dir, { cwd: "/work/alpha", sessionId: "3a11", pid: 100 }, clock);
		const again = registerSession(dir, { cwd: "/work/alpha", sessionId: "9f00", pid: 100, id: first.id, name: first.name }, clock);
		expect(again).toMatchObject({ id: first.id, name: first.name, sessionId: "9f00" });
		expect(livePeers(dir, clock)).toHaveLength(1);
	});

	it("reuses a label's record, so its mail waits in one inbox between two commands", () => {
		const first = registerCli(dir, { label: "claude", cwd: "/w", pid: 901 }, clock);
		now += 60_000;
		const again = registerCli(dir, { label: "claude", cwd: "/w", pid: 902 }, clock);
		expect(again.id).toBe(first.id);
		expect(again.updatedAt).toBe(now);
		expect(registerCli(dir, { cwd: "/w", pid: 903 }, clock).name).toMatch(/^cli-[a-f0-9]{4}$/);
		expect(registerCli(dir, { stem: "claude", cwd: "/w", pid: 904 }, clock).name).toMatch(/^claude-[a-f0-9]{4}$/);
	});

	it("leaves one record when two commands register one new label in the same instant", () => {
		// The other command's record lands between this one's lookup and its own write.
		const race = (otherId: string) => {
			let armed = true;
			const racing: Clock = {
				pidAlive: clock.pidAlive,
				now: () => {
					if (armed) {
						armed = false;
						createInbox(dir, otherId);
						writeRecord(dir, record({ id: otherId, name: "claude", kind: "cli", pid: 902, ttlMs: CLI_TTL_MS }));
					}
					return now;
				},
			};
			return registerCli(dir, { label: "claude", cwd: "/w", pid: 901 }, racing);
		};
		// The name is the smaller id's: this command takes that record over and removes its own.
		const low = "0".repeat(32);
		expect(race(low).id).toBe(low);
		expect(readRecords(dir).map((r) => [r.id, r.name])).toEqual([[low, "claude"]]);
		expect(readdirSync(dir).sort()).toEqual([low, `${low}.json`]);
		// Mail to the label reaches the one inbox either command reads.
		sendPeerMessage(dir, { from: "x", to: "claude", text: "hi" }, clock);
		expect(waitingCount(dir, low)).toBe(1);
		rmSync(dir, { recursive: true, force: true });
		// With the larger id it is the other command that gives way: this one keeps its record.
		const high = "f".repeat(32);
		const kept = race(high);
		expect(kept.id).not.toBe(high);
		expect(findLivePeer(dir, "claude", clock)?.id).toBe(kept.id);
	});

	it("refuses a label that is no name, or a running session's name", () => {
		const running = registerSession(dir, { cwd: "/work/alpha", sessionId: "3a11", pid: 100 }, clock);
		expect(() => registerCli(dir, { label: "../x", cwd: "/w", pid: 1 }, clock)).toThrowError(CliRegisterError);
		expect(() => registerCli(dir, { label: running.name, cwd: "/w", pid: 1 }, clock)).toThrowError(expect.objectContaining({ failure: { kind: "labelIsSession", label: running.name } }));
	});
});
