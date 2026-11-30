/**
 * The `peers` command line (agents/peers/cli.ts) against a session's side of
 * the registry (agents/peers/peer-session.ts): `ask` ends with the answer,
 * or says why none is coming, and never waits on a session that will not
 * answer.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT, runPeersCli } from "../../extensions/agents/peers/cli.ts";
import { PeerSession, RUNAWAY_LIMIT } from "../../extensions/agents/peers/peer-session.ts";
import { cliText, listRows } from "../../extensions/lib/peers/cli-text.ts";
import { type PeerMessage, sendPeerMessage, waitingCount } from "../../extensions/lib/peers/mailbox.ts";
import { type Clock, livePeers, readRecords } from "../../extensions/lib/peers/registry.ts";

let root: string;
let dir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "peers-cli-"));
	dir = join(root, "peers");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const COMMAND = "onecode peers";

async function cli(args: string[], extra: { input?: string; signal?: AbortSignal; clock?: Clock } = {}) {
	let out = "";
	let err = "";
	const code = await runPeersCli(args, {
		dir,
		cwd: "/caller",
		pid: process.pid,
		command: COMMAND,
		write: (text) => (out += text),
		writeError: (text) => (err += text),
		readInput: () => extra.input ?? "",
		pollMs: 5,
		clock: extra.clock,
		...(extra.signal ? { signal: extra.signal } : {}),
	});
	return { code, out, err };
}

/** A session named `alpha-a1` whose host runs `onMessage` for each delivery. */
function session(onMessage: (message: PeerMessage, s: PeerSession) => void = () => {}) {
	const s: PeerSession = new PeerSession(dir, { cwd: "/work/alpha", sessionId: "a1", pid: process.pid }, { deliver: (message) => onMessage(message, s), held: () => {} });
	const timer = setInterval(() => s.tick(), 5);
	return { s, stop: () => clearInterval(timer) };
}

describe("list, send and wait", () => {
	it("lists the live peers by name, or says there are none", async () => {
		expect(await cli(["list"])).toEqual({ code: EXIT.ok, out: "No sessions are running.\n", err: "" });
		const a = session();
		a.stop();
		await cli(["send", "alpha-a1", "hi", "--from", "claude"]);
		expect((await cli(["list"])).out).toBe("peer:alpha-a1  session  idle  /work/alpha\npeer:claude  command line  idle  /caller\n");
	});

	it("shows a folder under the home folder from ~", () => {
		const row = (cwd: string) => listRows([{ version: 1, id: "a".repeat(32), name: "alpha-a1", kind: "session", pid: 1, cwd, status: "idle", updatedAt: 0, ttlMs: 1 }], "/home/me");
		expect(row("/home/me/code/alpha")).toBe("peer:alpha-a1  session  idle  ~/code/alpha");
		expect(row("/home/me")).toBe("peer:alpha-a1  session  idle  ~");
		expect(row("/srv/alpha")).toBe("peer:alpha-a1  session  idle  /srv/alpha");
	});

	it("sends under a label, and wait prints the reply that queued for the label", async () => {
		const a = session((message, s) => s.send(message.from, `you said: ${message.text}`));
		const sent = await cli(["send", "peer:alpha-a1", "hello", "there", "--from", "claude"]);
		expect(sent).toMatchObject({ code: EXIT.ok, err: "" });
		expect(sent.out).toContain("Sent to peer:alpha-a1");
		expect(sent.out).toContain("onecode peers wait --as claude");
		const mail = await cli(["wait", "--as", "claude", "--timeout", "5"]);
		a.stop();
		expect(mail).toEqual({ code: EXIT.ok, out: "From peer:alpha-a1:\nyou said: hello there\n", err: "" });
	});

	it("reads the text from standard input for -", async () => {
		const got: string[] = [];
		const a = session((message) => got.push(message.text));
		await cli(["send", "alpha-a1", "-"], { input: "line one\nline two\n" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		a.stop();
		expect(got).toEqual(["line one\nline two\n"]);
	});

	it("times out with 124 when no mail comes", async () => {
		expect(await cli(["wait", "--as", "claude", "--timeout", "0.05"])).toEqual({ code: EXIT.timedOut, out: "", err: `${cliText.noMail("claude", 0.05)}\n` });
	});

	it("refuses with the reason: nobody of that name, a bad label, a session's name as a label, a bad option", async () => {
		const a = session();
		a.stop();
		// The caller's own label or record is never offered as a name to try.
		expect(await cli(["send", "nobody", "hi"])).toMatchObject({ code: EXIT.refused, err: 'No running session is named "nobody". Running: peer:alpha-a1.\n' });
		expect(await cli(["ask", "nobody", "hi", "--from", "claude"])).toMatchObject({ code: EXIT.refused, err: 'No running session is named "nobody". Running: peer:alpha-a1, peer:cli.\n' });
		expect((await cli(["send", "alpha-a1", "hi", "--from", "../x"])).err).toContain("cannot be a label");
		expect((await cli(["wait", "--as", "alpha-a1"])).err).toContain("is the name of a running session");
		expect((await cli(["wait"])).err).toContain("wait needs --as <label>");
		expect((await cli(["send", "alpha-a1"])).err).toContain("send needs a peer and a text");
		expect((await cli(["ask", "alpha-a1", "hi", "--timeout", "soon"])).err).toContain("--timeout takes a number of seconds");
		expect((await cli(["ask", "alpha-a1", "hi", "--loud"])).err).toContain("Unknown option --loud.");
		expect((await cli(["frobnicate"])).err).toContain('Unknown command "frobnicate"');
		expect(await cli([])).toMatchObject({ code: EXIT.refused });
		expect((await cli(["--help"])).out).toContain("Usage: onecode peers");
	});
});

describe("a command that fails", () => {
	it("ends with one plain line and its own exit code, not the code for no answer", async () => {
		let err = "";
		const code = await runPeersCli(["list"], {
			dir,
			cwd: "/caller",
			pid: process.pid,
			command: COMMAND,
			write: () => {
				throw new Error("write EPIPE");
			},
			writeError: (text) => (err += text),
			readInput: () => "",
		});
		expect(code).toBe(EXIT.failed);
		expect(EXIT.failed).toBe(70);
		expect(new Set(Object.values(EXIT)).size).toBe(Object.values(EXIT).length);
		expect(err).toBe(`${cliText.failed("write EPIPE")}\n`);
		// Even with nowhere to say so.
		const silent = await runPeersCli(["list"], { dir, cwd: "/caller", pid: process.pid, command: COMMAND, write: () => { throw new Error("gone"); }, writeError: () => { throw new Error("gone too"); }, readInput: () => "" });
		expect(silent).toBe(EXIT.failed);
	});

	it("lists every exit code in the usage text", async () => {
		const { out } = await cli(["--help"]);
		for (const code of Object.values(EXIT)) expect(out, String(code)).toMatch(new RegExp(`(^|[ ,:])${code} `, "m"));
	});
});

describe("ask", () => {
	it("prints the model's answer and leaves no record of its own", async () => {
		const a = session((message, s) => {
			s.delivered([message.replyId as string]);
			s.send(message.from, "4");
			s.turnEnded("Sent.");
		});
		const asked = await cli(["ask", "alpha-a1", "what is 2+2?", "--from", "claude"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.ok, out: "4\n", err: "" });
		expect(livePeers(dir).map((r) => r.name)).toEqual(["alpha-a1"]);
		expect(readRecords(dir)).toHaveLength(1);
	});

	it("shows mail that is not the answer instead of dropping it with its record", async () => {
		const a = session((message, s) => {
			s.delivered([message.replyId as string]);
			// Something else reaches the asker first: not the answer, and its inbox goes when the command ends.
			sendPeerMessage(dir, { from: "beta-b0", to: message.from, text: "unrelated note\nsecond line" });
			setTimeout(() => s.send(message.from, "4"), 40);
		});
		const asked = await cli(["ask", "alpha-a1", "what is 2+2?", "--from", "claude"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.ok, out: "4\n", err: `${cliText.otherMail("beta-b0", "unrelated note\nsecond line")}\n` });
	});

	it("says in the usage text what name an ask goes out under", async () => {
		expect((await cli(["--help"])).out).toMatch(/ask <peer>[^\n]*\n[^\n]*\n\s+<label>-<4 hex digits> \(cli-<4 hex digits> without --from\)/);
	});

	it("prints the turn's final text when the model sent nothing", async () => {
		const a = session((message, s) => {
			s.delivered([message.replyId as string]);
			s.turnEnded("2+2 is 4.");
		});
		const asked = await cli(["ask", "alpha-a1", "what is 2+2?"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.ok, out: "2+2 is 4.\n", err: "" });
	});

	it("says the session finished its turn without replying", async () => {
		const a = session((message, s) => {
			s.delivered([message.replyId as string]);
			s.setBusy(true);
			setTimeout(() => {
				s.turnEnded(undefined);
				s.setBusy(false);
			}, 20);
		});
		const asked = await cli(["ask", "alpha-a1", "what is 2+2?"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.noAnswer, out: "", err: `${cliText.noAnswer("alpha-a1")}\n` });
	});

	it("keeps waiting while the session works on the question", async () => {
		const a = session((message, s) => {
			s.setBusy(true);
			setTimeout(() => {
				s.delivered([message.replyId as string]);
				s.turnEnded("done after a while");
				s.setBusy(false);
			}, 120);
		});
		const asked = await cli(["ask", "alpha-a1", "long job"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.ok, out: "done after a while\n", err: "" });
	});

	it("says the session went away, and takes an unread question back", async () => {
		const a = session();
		a.stop();
		setTimeout(() => a.s.close(true), 30);
		const asked = await cli(["ask", "alpha-a1", "anyone?"]);
		expect(asked).toEqual({ code: EXIT.gone, out: "", err: `${cliText.gone("alpha-a1", false)}\n` });
	});

	it("returns the published answer when the peer replies and quits during the liveness check", async () => {
		const a = session((message, s) => {
			s.delivered([message.replyId!]);
			s.send(message.from, "done");
			s.close(true);
		});
		a.stop();
		const clock = {
			now: Date.now,
			pidAlive: () => {
				if (!waitingCount(dir, a.s.id)) return true;
				a.s.tick();
				return false;
			},
		};
		expect(await cli(["ask", "alpha-a1", "ready?"], { clock })).toEqual({ code: EXIT.ok, out: "done\n", err: "" });
	});

	it("takes the question back from a session that holds mail for its user", async () => {
		const a = session();
		for (let i = 0; i < RUNAWAY_LIMIT; i++) {
			sendPeerMessage(dir, { from: "beta-b0", to: "alpha-a1", text: `m${i}` });
			a.s.tick();
		}
		const asked = await cli(["ask", "alpha-a1", "one more"]);
		a.stop();
		expect(asked).toEqual({ code: EXIT.holding, out: "", err: `${cliText.holding("alpha-a1")}\n` });
		expect(waitingCount(dir, a.s.id)).toBe(0);
	});

	it("times out with 124, saying whether the question was read", async () => {
		const unread = session();
		unread.stop();
		expect(await cli(["ask", "alpha-a1", "anyone?", "--timeout", "0.05"])).toEqual({ code: EXIT.timedOut, out: "", err: `${cliText.timedOut("alpha-a1", 0.05, false, COMMAND)}\n` });
		expect(waitingCount(dir, unread.s.id)).toBe(0);
		const reading = setInterval(() => unread.s.tick(), 5);
		const asked = await cli(["ask", "alpha-a1", "anyone?", "--timeout", "0.4"]);
		clearInterval(reading);
		expect(asked).toEqual({ code: EXIT.timedOut, out: "", err: `${cliText.timedOut("alpha-a1", 0.4, true, COMMAND)}\n` });
	});

	it("stops when told to, taking an unread question back", async () => {
		const a = session();
		a.stop();
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 30);
		const asked = await cli(["ask", "alpha-a1", "anyone?"], { signal: stop.signal });
		expect(asked).toEqual({ code: EXIT.stopped, out: "", err: `${cliText.stopped(true)}\n` });
		expect(livePeers(dir).map((r) => r.name)).toEqual(["alpha-a1"]);
	});
});
