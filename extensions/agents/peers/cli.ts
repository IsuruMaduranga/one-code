/**
 * `<bin> peers`: the peer registry from a shell, with no session. Another
 * tool (a different coding agent, a script) uses it to talk to a running
 * session of this product:
 *
 *     <bin> peers list
 *     <bin> peers send <peer> <text> [--from <label>]
 *     <bin> peers ask  <peer> <text> [--from <label>] [--timeout <seconds>]
 *     <bin> peers wait --as <label> [--timeout <seconds>]
 *
 * `send` leaves a message and returns; the answer goes to the label's inbox,
 * which keeps mail for ten minutes after the label's last command, and
 * `wait` reads it. `ask` sends a question and blocks for its answer: the
 * message carries a `replyId`, the session lists it in its record while it
 * owes the answer, and this command ends as soon as the answer arrives, the
 * session ends its turn without one, the session disappears, or the timeout
 * passes. It never hangs on a session that will not answer.
 *
 * The bundled app loads this file through pi's TypeScript loader, as it
 * loads the doctor (lib/app/create-app.mjs). From a checkout it also runs
 * directly: `node extensions/agents/peers/cli.ts <args>`. It imports only
 * lib/peers/ and the brand: no pi, no profile.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { whenAborted } from "../../lib/core/abort.ts";
import { brand, productStateDir } from "../../lib/profile/brand.mjs";
import { isPeerAddress, peerNameOf } from "../../lib/peers/address.ts";
import { cliText, listRows, registerFailure, sendFailure, usage } from "../../lib/peers/cli-text.ts";
import { claimMessages, isWaiting, type PeerMessage, PeerSendError, type SentMessage, sendPeerMessage, withdrawMessage } from "../../lib/peers/mailbox.ts";
import { CliRegisterError, registerCli } from "../../lib/peers/register.ts";
import { type Clock, isLive, livePeers, type PeerRecord, peersDir, readRecord, removeRecord, SESSION_REFRESH_MS, systemClock, writeRecord } from "../../lib/peers/registry.ts";

export interface PeersCliOptions {
	/** The registry folder (`<state dir>/peers`). */
	dir: string;
	cwd: string;
	pid: number;
	/** How the command is spelled in its own messages. */
	command: string;
	write(text: string): void;
	writeError(text: string): void;
	/** Standard input, for a `-` text. */
	readInput(): string;
	clock?: Clock;
	/** How often a blocked command looks again, in milliseconds. */
	pollMs?: number;
	/** Aborted when the process is told to stop: a blocked command cleans up and returns. */
	signal?: AbortSignal;
}

/** `failed`: the command itself broke (it could not load, or threw); the launcher uses the same number (lib/app/create-app.mjs). */
export const EXIT = { ok: 0, refused: 1, noAnswer: 2, gone: 3, holding: 4, failed: 70, timedOut: 124, stopped: 130 } as const;

const DEFAULT_TIMEOUT_SECONDS = 110;

interface Parsed {
	positional: string[];
	flags: Map<string, string>;
	problem?: string;
}

const FLAGS = new Set(["--from", "--as", "--timeout"]);

function parse(args: readonly string[]): Parsed {
	const positional: string[] = [];
	const flags = new Map<string, string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			positional.push(...args.slice(i + 1));
			break;
		}
		if (!FLAGS.has(arg)) {
			if (arg.startsWith("--")) return { positional, flags, problem: `Unknown option ${arg}.` };
			positional.push(arg);
			continue;
		}
		const value = args[++i];
		if (value === undefined) return { positional, flags, problem: `${arg} needs a value.` };
		flags.set(arg, value);
	}
	return { positional, flags };
}

/** `--timeout` in seconds: a positive number, or the default. */
function timeoutOf(flags: Map<string, string>): number | undefined {
	const raw = flags.get("--timeout");
	if (raw === undefined) return DEFAULT_TIMEOUT_SECONDS;
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

const peerName = (value: string): string => (isPeerAddress(value) ? peerNameOf(value) : value);

/**
 * Run one `peers` command; resolves to the exit code. A failure nobody
 * expected (a write to a closed stream, an unreadable state folder) ends with
 * one plain line and `EXIT.failed`: never a stack trace, and never a code
 * that means something else.
 */
export async function runPeersCli(args: readonly string[], options: PeersCliOptions): Promise<number> {
	try {
		return await runCommand(args, options);
	} catch (error) {
		try {
			options.writeError(`${cliText.failed(error instanceof Error ? error.message : String(error))}\n`);
		} catch {
			// The streams themselves are gone: the exit code is all that is left to say.
		}
		return EXIT.failed;
	}
}

/** What each command reads: the parsed arguments, and the helpers `runCommand` builds for them. */
interface Run {
	options: PeersCliOptions;
	flags: Map<string, string>;
	/** `--timeout`, checked. */
	seconds: number;
	clock: Clock;
	fail(text: string, code?: number): number;
	register(caller: { label?: string; stem?: string }): PeerRecord | number;
	pause(): Promise<boolean>;
	keepFresh(own: PeerRecord): PeerRecord;
	text(): string | number;
	send(own: PeerRecord, body: string, replyId?: string): SentMessage | number;
}

async function runCommand(args: readonly string[], options: PeersCliOptions): Promise<number> {
	const { dir, command, write, writeError } = options;
	const clock = options.clock ?? systemClock;
	const pollMs = options.pollMs ?? 250;
	const [verb, ...rest] = args;
	const { positional, flags, problem } = parse(rest);
	const fail = (text: string, code: number = EXIT.refused): number => {
		writeError(`${text}\n`);
		return code;
	};
	if (verb === undefined || verb === "help" || verb === "--help" || verb === "-h") {
		write(`${usage(command)}\n`);
		return verb === undefined ? EXIT.refused : EXIT.ok;
	}
	if (problem) return fail(`${problem}\n\n${usage(command)}`);
	const seconds = timeoutOf(flags);
	if (seconds === undefined) return fail("--timeout takes a number of seconds above zero.");

	const register = (caller: { label?: string; stem?: string }): PeerRecord | number => {
		try {
			return registerCli(dir, { ...caller, cwd: options.cwd, pid: options.pid }, clock);
		} catch (error) {
			if (error instanceof CliRegisterError) return fail(registerFailure(error.failure));
			throw error;
		}
	};
	/** Sleep one poll; false when the process was told to stop. */
	const pause = (): Promise<boolean> =>
		new Promise((resolve) => {
			if (options.signal?.aborted) return resolve(false);
			const timer = setTimeout(() => {
				off();
				resolve(true);
			}, pollMs);
			const off = whenAborted(options.signal, () => {
				clearTimeout(timer);
				resolve(false);
			});
		});
	/** Keep a blocked command's own record live while it waits. */
	const keepFresh = (own: PeerRecord): PeerRecord => {
		if (clock.now() - own.updatedAt < SESSION_REFRESH_MS) return own;
		const fresh = { ...own, updatedAt: clock.now() };
		writeRecord(dir, fresh);
		return fresh;
	};
	const text = (): string | number => {
		const words = positional.slice(1);
		if (words.length === 0) return fail(`${verb} needs a peer and a text.\n\n${usage(command)}`);
		return words.length === 1 && words[0] === "-" ? options.readInput() : words.join(" ");
	};
	const send = (own: PeerRecord, body: string, replyId?: string): SentMessage | number => {
		try {
			return sendPeerMessage(dir, { from: own.name, to: peerName(positional[0]), text: body, ...(replyId ? { replyId } : {}) }, clock);
		} catch (error) {
			if (error instanceof PeerSendError) return fail(sendFailure(error.failure, command));
			throw error;
		}
	};

	const run: Run = { options, flags, seconds, clock, fail, register, pause, keepFresh, text, send };
	switch (verb) {
		case "list":
			return list(run);
		case "send":
			return sendCommand(run);
		case "wait":
			return wait(run);
		case "ask":
			return ask(run);
	}
	return fail(`Unknown command "${verb}".\n\n${usage(command)}`);
}

/** `list`: the live peers, by name. */
function list({ options, clock }: Run): number {
	options.write(`${listRows(livePeers(options.dir, clock).sort((a, b) => a.name.localeCompare(b.name)))}\n`);
	return EXIT.ok;
}

/** `send`: leave the message under the label and return. */
function sendCommand({ options, flags, register, text, send }: Run): number {
	const body = text();
	if (typeof body === "number") return body;
	const own = register({ label: flags.get("--from") ?? "cli" });
	if (typeof own === "number") return own;
	const sent = send(own, body);
	if (typeof sent === "number") return sent;
	options.write(`${cliText.sent(sent.recipient, own.name, options.command)}\n`);
	return EXIT.ok;
}

/** `wait`: print the label's mail, or block until some arrives. */
async function wait({ options, flags, seconds, clock, fail, register, pause, keepFresh }: Run): Promise<number> {
	const { dir, command, write } = options;
	const label = flags.get("--as");
	if (label === undefined) return fail(`wait needs --as <label>.\n\n${usage(command)}`);
	let own = register({ label });
	if (typeof own === "number") return own;
	const deadline = clock.now() + seconds * 1000;
	for (;;) {
		const mail = claimMessages(dir, own.id);
		if (mail.length > 0) {
			write(`${mail.map((message) => cliText.mail(message.from, message.text)).join("\n\n")}\n`);
			return EXIT.ok;
		}
		if (clock.now() >= deadline) return fail(cliText.noMail(own.name, seconds), EXIT.timedOut);
		if (!(await pause())) return fail(cliText.stopped(false), EXIT.stopped);
		own = keepFresh(own);
	}
}

/** `ask`: send a question and block for its answer (see the header). */
async function ask({ options, flags, seconds, clock, fail, register, pause, keepFresh, text, send }: Run): Promise<number> {
	const { dir, command, write, writeError } = options;
	const body = text();
	if (typeof body === "number") return body;
	// A record of its own for this one exchange: only the answer lands in its inbox, and it goes when the command ends.
	let own = register({ stem: flags.get("--from") ?? "cli" });
	if (typeof own === "number") return own;
	const mine = own;
	try {
		const replyId = randomBytes(8).toString("hex");
		const sent = send(mine, body, replyId);
		if (typeof sent === "number") return sent;
		const { message, recipient } = sent;
		/** Take the mail that has arrived. Anything that is not the answer is shown at once: this command's inbox goes when it ends, so mail left there would be dropped unseen. */
		const answer = (): PeerMessage | undefined => {
			let reply: PeerMessage | undefined;
			for (const mail of claimMessages(dir, mine.id)) {
				if (reply === undefined && mail.inReplyTo === replyId) reply = mail;
				else writeError(`${cliText.otherMail(mail.from, mail.text)}\n`);
			}
			return reply;
		};
		const deadline = clock.now() + seconds * 1000;
		/** When this command first saw the question gone from the session's inbox. */
		let takenAt: number | undefined;
		for (;;) {
			const reply = answer();
			if (reply) {
				write(`${reply.text}\n`);
				return EXIT.ok;
			}
			const waiting = isWaiting(dir, recipient.id, message.id);
			const target = readRecord(dir, recipient.id);
			if (!target || !isLive(target, clock)) return fail(cliText.gone(recipient.name, waiting && withdrawMessage(dir, recipient.id, message.id)), EXIT.gone);
			if (waiting && target.holding && withdrawMessage(dir, recipient.id, message.id)) return fail(cliText.holding(recipient.name), EXIT.holding);
			if (!waiting) {
				takenAt ??= clock.now();
				// A record written after the question was taken lists it until the answer is out (peer-session.ts): not listed means no answer is coming.
				// Only a session keeps that list; a command-line label that read the question answers when its caller does.
				if (target.kind === "session" && target.updatedAt > takenAt && !target.answering?.includes(replyId)) {
					const late = answer();
					if (late) {
						write(`${late.text}\n`);
						return EXIT.ok;
					}
					return fail(cliText.noAnswer(recipient.name), EXIT.noAnswer);
				}
			}
			if (clock.now() >= deadline) return fail(cliText.timedOut(recipient.name, seconds, !waiting || !withdrawMessage(dir, recipient.id, message.id), command), EXIT.timedOut);
			if (!(await pause())) return fail(cliText.stopped(withdrawMessage(dir, recipient.id, message.id)), EXIT.stopped);
			own = keepFresh(own);
		}
	} finally {
		removeRecord(dir, mine.id);
	}
}

/** The options of a real run: the product's state folder, the process's streams, and a stop on SIGINT or SIGTERM. */
export function processOptions(command: string = `${brand.bin} peers`): PeersCliOptions {
	const stop = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
	return {
		dir: peersDir(productStateDir(process.env, homedir())),
		cwd: process.cwd(),
		pid: process.pid,
		command,
		write: (text) => process.stdout.write(text),
		writeError: (text) => process.stderr.write(text),
		readInput: () => readFileSync(0, "utf-8"),
		signal: stop.signal,
	};
}

/** Run directly from a checkout: `node extensions/agents/peers/cli.ts <args>`. */
function isMain(): boolean {
	try {
		return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	void runPeersCli(process.argv.slice(2), processOptions(`node ${process.argv[1]}`)).then((code) => {
		process.exitCode = code;
	});
}
