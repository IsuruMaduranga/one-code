/**
 * One session's side of peer messaging (agents/peers/peer-session.ts): mail
 * goes from the inbox to the host, the runaway guard holds it after too many
 * hand-overs with no input from the user, and a sender that blocks gets an
 * answer or a record that says none is coming.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PeerSession, type PeerSessionHost, RUNAWAY_LIMIT } from "../../extensions/agents/peers/peer-session.ts";
import { isAnswerTo, noAnswerComing } from "../../extensions/lib/peers/ask.ts";
import { claimMessages, type PeerMessage, sendPeerMessage, waitingCount } from "../../extensions/lib/peers/mailbox.ts";
import { registerCli } from "../../extensions/lib/peers/register.ts";
import { type Clock, type PeerRecord, readRecord, SESSION_REFRESH_MS, SESSION_TTL_MS } from "../../extensions/lib/peers/registry.ts";

let root: string;
let dir: string;
let now: number;
const clock: Clock = { now: () => now, pidAlive: () => true };

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "peer-session-"));
	dir = join(root, "peers");
	now = 5_000_000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function mount(cwd = "/work/alpha", sessionId = "a1") {
	const delivered: Array<{ message: PeerMessage; busy: boolean }> = [];
	const held: Array<{ waiting: number; latest?: string }> = [];
	const host: PeerSessionHost = {
		deliver: (message, busy) => delivered.push({ message, busy }),
		held: (waiting, latest) => held.push({ waiting, latest: latest?.text }),
	};
	const session = new PeerSession(dir, { cwd, sessionId, pid: process.pid }, host, clock);
	const record = () => readRecord(dir, session.id) as PeerRecord;
	return { session, delivered, held, record };
}

/** A caller on the command line, with an inbox for answers. */
const caller = (label = "claude") => registerCli(dir, { label, cwd: "/w", pid: 1 }, clock);

describe("receiving", () => {
	it("registers the session and hands its mail to the host, saying whether a turn runs", () => {
		const a = mount();
		expect(a.record()).toMatchObject({ name: "alpha-a1", kind: "session", status: "idle", ttlMs: SESSION_TTL_MS });
		sendPeerMessage(dir, { from: "beta-b0", to: "alpha-a1", text: "one" }, clock);
		a.session.tick();
		a.session.setBusy(true);
		expect(a.record().status).toBe("busy");
		sendPeerMessage(dir, { from: "beta-b0", to: "alpha-a1", text: "two" }, clock);
		a.session.tick();
		expect(a.delivered.map((d) => [d.message.text, d.busy])).toEqual([["one", false], ["two", true]]);
		expect(waitingCount(dir, a.session.id)).toBe(0);
	});

	it("refreshes its record on the timer, so it stays live", () => {
		const a = mount();
		const first = a.record().updatedAt;
		now += SESSION_REFRESH_MS - 1;
		a.session.tick();
		expect(a.record().updatedAt).toBe(first);
		now += 1;
		a.session.tick();
		expect(a.record().updatedAt).toBe(now);
	});

	it("does nothing once closed, and removes its record when the process ends", () => {
		const a = mount();
		sendPeerMessage(dir, { from: "beta-b0", to: "alpha-a1", text: "late" }, clock);
		a.session.close(false);
		a.session.tick();
		expect(a.delivered).toEqual([]);
		expect(a.record()).toBeDefined();
		a.session.close(true);
		expect(readRecord(dir, a.session.id)).toBeUndefined();
	});
});

describe("the runaway guard", () => {
	const flood = (a: ReturnType<typeof mount>, count: number) => {
		for (let i = 0; i < count; i++) {
			sendPeerMessage(dir, { from: "beta-b0", to: a.session.name, text: `m${i}` }, clock);
			a.session.tick();
		}
	};

	it("holds mail after the limit of hand-overs with no input from the user, and says so once per arrival", () => {
		const a = mount();
		flood(a, RUNAWAY_LIMIT);
		expect(a.delivered).toHaveLength(RUNAWAY_LIMIT);
		expect(a.record().holding).toBeUndefined();
		flood(a, 2);
		a.session.tick();
		expect(a.delivered).toHaveLength(RUNAWAY_LIMIT);
		expect(waitingCount(dir, a.session.id)).toBe(2);
		expect(a.record().holding).toBe(true);
		expect(a.held).toEqual([{ waiting: 1, latest: `m0` }, { waiting: 2, latest: "m1" }]);
	});

	it("counts a message steered into a running turn too", () => {
		const a = mount();
		a.session.setBusy(true);
		flood(a, RUNAWAY_LIMIT + 1);
		expect(a.delivered).toHaveLength(RUNAWAY_LIMIT);
		expect(a.record().holding).toBe(true);
	});

	it("lets the held mail in when the user types, and starts counting again", () => {
		const a = mount();
		flood(a, RUNAWAY_LIMIT + 3);
		a.session.userInput();
		expect(a.record().holding).toBeUndefined();
		a.session.tick();
		expect(a.delivered).toHaveLength(RUNAWAY_LIMIT + 3);
		flood(a, RUNAWAY_LIMIT - 1);
		expect(a.delivered).toHaveLength(2 * RUNAWAY_LIMIT + 2);
		expect(a.record().holding).toBeUndefined();
	});

	it("counts one hand-over for mail that arrived together", () => {
		const a = mount();
		for (let i = 0; i < RUNAWAY_LIMIT + 5; i++) sendPeerMessage(dir, { from: "beta-b0", to: a.session.name, text: `m${i}` }, clock);
		a.session.tick();
		expect(a.delivered).toHaveLength(RUNAWAY_LIMIT + 5);
		expect(a.record().holding).toBeUndefined();
	});
});

describe("sending", () => {
	it("puts a message in a live peer's inbox under this session's name", () => {
		const a = mount("/work/alpha", "a1");
		const b = mount("/work/beta", "b0");
		const sent = a.session.send("beta-b0", "hello");
		expect(sent).toMatchObject({ ok: true, answered: false, recipient: { name: "beta-b0", status: "idle" } });
		b.session.tick();
		expect(b.delivered.map((d) => [d.message.from, d.message.to, d.message.text, d.message.inReplyTo])).toEqual([["alpha-a1", "beta-b0", "hello", undefined]]);
	});

	it("fails with the reason: itself, nobody of that name", () => {
		const a = mount();
		mount("/work/beta", "b0");
		expect(a.session.send("alpha-a1", "hi")).toEqual({ ok: false, failure: { kind: "self", name: "alpha-a1" } });
		expect(a.session.send("gamma-00", "hi")).toEqual({ ok: false, failure: { kind: "notLive", name: "gamma-00", live: ["beta-b0"] } });
	});

	it("lists the other live peers, not itself", () => {
		const a = mount();
		mount("/work/beta", "b0");
		caller();
		expect(a.session.list()).toMatchObject({ self: "alpha-a1", peers: [{ name: "beta-b0" }, { name: "claude" }] });
	});
});

describe("a sender that blocks for the answer", () => {
	const ask = (a: ReturnType<typeof mount>, from: PeerRecord, replyId: string, text = "what is 2+2?") => sendPeerMessage(dir, { from: from.name, to: a.session.name, text, replyId }, clock);
	const answers = (from: PeerRecord) => claimMessages(dir, from.id).map((m) => [m.text, m.inReplyTo]);

	it("lists the question in its record from the tick that took it", () => {
		const a = mount();
		ask(a, caller(), "r1");
		expect(a.record().answering).toBeUndefined();
		a.session.tick();
		expect(a.record().answering).toEqual(["r1"]);
		expect(a.delivered[0].message.replyId).toBe("r1");
	});

	it("sends the model's first message to the sender as the answer, and drops the question after", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.delivered(["r1"]);
		expect(a.session.send("claude", "4")).toMatchObject({ ok: true, answered: true });
		expect(a.record().answering).toBeUndefined();
		expect(a.session.send("claude", "anything else?")).toMatchObject({ ok: true, answered: false });
		a.session.turnEnded("The answer was sent.");
		expect(answers(claude)).toEqual([["4", "r1"], ["anything else?", undefined]]);
	});

	it("does not take a message sent before the question reached the conversation as its answer", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		expect(a.session.send("claude", "unrelated")).toMatchObject({ ok: true, answered: false });
		expect(a.record().answering).toEqual(["r1"]);
		a.session.delivered(["r1"]);
		expect(a.session.send("claude", "4")).toMatchObject({ ok: true, answered: true });
		expect(answers(claude)).toEqual([["unrelated", undefined], ["4", "r1"]]);
	});

	it("sends the turn's final text as the answer when the model sent nothing", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.delivered(["r1"]);
		a.session.turnEnded("2+2 is 4.");
		expect(answers(claude)).toEqual([["2+2 is 4.", "r1"]]);
		expect(a.record().answering).toBeUndefined();
		// Once: the next turn owes nothing.
		a.session.turnEnded("Something else.");
		expect(answers(claude)).toEqual([]);
	});

	it("keeps a question that has not reached the conversation yet open across a turn's end", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.turnEnded("The earlier turn's last words.");
		expect(answers(claude)).toEqual([]);
		expect(a.record().answering).toEqual(["r1"]);
		a.session.delivered(["r1"]);
		a.session.turnEnded("4");
		expect(answers(claude)).toEqual([["4", "r1"]]);
	});

	it("closes the question unanswered when the turn ends with no text", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.delivered(["r1"]);
		a.session.turnEnded(undefined);
		expect(answers(claude)).toEqual([]);
		expect(a.record().answering).toBeUndefined();
	});

	it("sends no automatic answer to a peer the model's own send to was refused in the turn", () => {
		const a = mount();
		const claude = caller("claude");
		const script = caller("script");
		ask(a, claude, "r1");
		ask(a, script, "r2");
		a.session.tick();
		a.session.delivered(["r1", "r2"]);
		a.session.sendRefused("claude");
		a.session.turnEnded("the answer the user said not to send");
		expect(answers(claude)).toEqual([]);
		expect(answers(script)).toEqual([["the answer the user said not to send", "r2"]]);
		expect(a.record().answering).toBeUndefined();
	});

	it("sends the model's own answer when a later send to that peer goes through", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.delivered(["r1"]);
		a.session.sendRefused("claude");
		expect(a.session.send("claude", "4")).toMatchObject({ ok: true, answered: true });
		a.session.turnEnded("done");
		expect(answers(claude)).toEqual([["4", "r1"]]);
	});

	it("sends no automatic answer the host says the session may not send", () => {
		const a = mount();
		const claude = caller("claude");
		const script = caller("script");
		ask(a, claude, "r1");
		ask(a, script, "r2");
		a.session.tick();
		a.session.delivered(["r1", "r2"]);
		const asked: string[][] = [];
		a.session.turnEnded("final words", (to, text) => {
			asked.push([to, text]);
			return to !== "claude";
		});
		expect(asked).toEqual([["claude", "final words"], ["script", "final words"]]);
		expect(answers(claude)).toEqual([]);
		expect(answers(script)).toEqual([["final words", "r2"]]);
		expect(a.record().answering).toBeUndefined();
	});

	// The two halves of the protocol together: what this session writes, as the blocked sender reads it (lib/peers/ask.ts).
	it("lets the sender read the answer as its answer, and a listed question as one still owed", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		const takenAt = now;
		a.session.tick();
		now += 1;
		a.session.setBusy(true);
		expect(noAnswerComing(a.record(), "r1", takenAt)).toBe(false);
		a.session.delivered(["r1"]);
		now += 1;
		a.session.turnEnded("4");
		const [reply] = claimMessages(dir, claude.id);
		expect(isAnswerTo(reply, "r1")).toBe(true);
		expect(isAnswerTo(reply, "r2")).toBe(false);
		expect(noAnswerComing(a.record(), "r1", takenAt)).toBe(true);
	});

	it("lets the sender read a question closed without an answer as such, and only from a record written after it was taken", () => {
		const a = mount();
		const claude = caller();
		ask(a, claude, "r1");
		a.session.tick();
		a.session.delivered(["r1"]);
		const takenAt = now;
		a.session.turnEnded(undefined);
		// Written in the same millisecond the sender saw the question taken: not yet proof.
		expect(noAnswerComing(a.record(), "r1", takenAt)).toBe(false);
		now += 1;
		a.session.setBusy(true);
		expect(noAnswerComing(a.record(), "r1", takenAt)).toBe(true);
		expect(claimMessages(dir, claude.id)).toEqual([]);
		// A command-line label keeps no list: its record never says no answer is coming.
		expect(noAnswerComing({ ...a.record(), kind: "cli" }, "r1", takenAt)).toBe(false);
	});

	it("answers each of two senders its own question", () => {
		const a = mount();
		const claude = caller("claude");
		const script = caller("script");
		ask(a, claude, "r1");
		ask(a, script, "r2");
		a.session.tick();
		a.session.delivered(["r1", "r2"]);
		a.session.send("script", "for the script");
		a.session.turnEnded("for whoever is left");
		expect(answers(script)).toEqual([["for the script", "r2"]]);
		expect(answers(claude)).toEqual([["for whoever is left", "r1"]]);
	});
});
