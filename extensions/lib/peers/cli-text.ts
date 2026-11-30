/**
 * The words of the `peers` command line (agents/peers/cli.ts). Its reader is
 * usually a model running the command from another tool's shell, so every
 * line is plain, short and says what to do next. No pi imports and no
 * profile: the command runs without a session.
 */

import { homedir } from "node:os";
import { tildify } from "../profile/paths.ts";
import { peerAddress } from "./address.ts";
import type { PeerSendFailure } from "./mailbox.ts";
import type { CliRegisterFailure } from "./register.ts";
import type { PeerRecord } from "./registry.ts";

/** How the command is spelled in its own messages (`onecode peers`, or the checkout's `node …/cli.ts`). */
export type CommandName = string;

export function usage(command: CommandName): string {
	return [
		`Usage: ${command} <list | send | ask | wait>`,
		"",
		`  ${command} list`,
		"      List sessions and command-line labels on this machine.",
		`  ${command} send <peer> <text> [--from <label>]`,
		"      Put a message in a peer's inbox and return. Replies go to the label (default: cli).",
		`  ${command} ask <peer> <text> [--from <label>] [--timeout <seconds>]`,
		"      Send, then wait for that session's answer and print it. The session sees the sender as",
		"      <label>-<4 hex digits> (cli-<4 hex digits> without --from): a name of its own for this one question.",
		`  ${command} wait --as <label> [--timeout <seconds>]`,
		"      Print the mail waiting for a label, or wait for some.",
		"",
		"<peer> is a name from list, with or without its peer: prefix. Use ask for sessions.",
		"To exchange messages between command-line labels, use send and wait. Pass - as <text> to read standard input.",
		"Timeouts default to 110 seconds. Exit codes: 0 done, 1 not sent, 2 the session ended its turn without answering,",
		"3 the session went away, 4 the session is holding mail for its user, 70 the command itself failed, 124 timed out,",
		"130 stopped by a signal.",
	].join("\n");
}

/** One row per peer; a folder under `home` is shown from `~`. */
export function listRows(peers: readonly PeerRecord[], home: string = homedir()): string {
	if (peers.length === 0) return "No sessions are running.";
	return peers.map((peer) => [peerAddress(peer.name), peer.kind === "cli" ? "command line" : "session", peer.holding ? "holding mail for its user" : peer.status, tildify(peer.cwd, home)].join("  ")).join("\n");
}

export function sendFailure(failure: PeerSendFailure, command: CommandName): string {
	switch (failure.kind) {
		case "notLive":
			return `No running session is named "${failure.name}".${failure.live.length > 0 ? ` Running: ${failure.live.map(peerAddress).join(", ")}.` : ` None is running: start one, then run ${command} list.`}`;
		case "tooLarge":
			return `The message is ${failure.bytes} bytes and a message holds at most ${failure.max}. Send a shorter one, or put the content in a file and send its path.`;
		case "empty":
			return "The message has no text.";
		case "writeFailed":
			return `Could not write to ${peerAddress(failure.name)}'s inbox: ${failure.osMessage}`;
	}
}

export function registerFailure(failure: CliRegisterFailure): string {
	if (failure.kind === "badLabel") return `"${failure.label}" cannot be a label: use letters, digits, dot, underscore or hyphen, starting with a letter or digit, at most 64.`;
	return `"${failure.label}" is the name of a running session. Pick another label.`;
}

export const cliText = {
	/** The command itself broke: one line, with the reason the system gave. */
	failed: (reason: string): string => `The command could not finish: ${reason}`,
	sent: (to: PeerRecord, label: string, command: CommandName): string =>
		`Sent to ${peerAddress(to.name)} (${to.kind === "cli" ? "a command-line caller" : `that session is ${to.status}`}). Its replies go to ${peerAddress(label)}: read them with ${command} wait --as ${label}`,
	/** One received message: who sent it, then its text. */
	mail: (from: string, text: string): string => `From ${peerAddress(from)}:\n${text}`,
	/** Mail an `ask` received that is not its answer, shown on standard error. */
	otherMail: (from: string, text: string): string => `Also received, not the answer. From ${peerAddress(from)}:\n${text}`,
	noMail: (label: string, seconds: number): string => `No mail for ${peerAddress(label)} after ${seconds} seconds.`,
	gone: (name: string, withdrawn: boolean): string => `${peerAddress(name)} went away before it answered.${withdrawn ? " It had not read the question, which was taken back." : ""}`,
	holding: (name: string): string =>
		`${peerAddress(name)} is holding peer messages for its user: it took too many in a row without input from them. The question was taken back. Ask the user to type something in that session, then ask again.`,
	noAnswer: (name: string): string => `${peerAddress(name)} finished its turn without replying. It read the question; its turn was interrupted, failed or ended with no text, or its reply was not allowed there.`,
	timedOut: (name: string, seconds: number, read: boolean, command: CommandName): string =>
		read
			? `No answer from ${peerAddress(name)} after ${seconds} seconds. It has read the question and may still be working; an answer that comes now is lost. For long work, ask again with a longer --timeout, or use ${command} send with --from and ${command} wait.`
			: `No answer from ${peerAddress(name)} after ${seconds} seconds. It had not read the question, which was taken back.`,
	stopped: (withdrawn: boolean): string => `Stopped.${withdrawn ? " The question had not been read and was taken back." : ""}`,
};
