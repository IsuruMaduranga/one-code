/**
 * The words of peer messaging inside a session: what a profile supplies
 * (`PeersText`: the frame an incoming message arrives in, and the passages
 * the agent tools gain) and what the base words itself (the results of a
 * send, the peer rows of `list_agents`, the notice for held mail). The
 * command line's words are in cli-text.ts.
 */

import { homedir } from "node:os";
import { brand } from "../profile/brand.mjs";
import { tildify } from "../profile/paths.ts";
import type { LiveTools } from "../profile/live-tools.ts";
import { forLive } from "../profile/live-words.ts";
import { sanitizeDisplayText } from "../ui/terminal-text.ts";
import { peerAddress } from "./address.ts";
import type { PeerSendFailure } from "./mailbox.ts";
import type { PeerKind, PeerRecord, PeerStatus } from "./registry.ts";

/** The profile's part (the profile's `text.peers`); a profile supplies it while the `peers` feature is on. */
export interface PeersText {
	/** The frame of an incoming peer message (lib/notify/peer-message.ts). */
	message: {
		/** Opens a message delivered while the session is idle. */
		opener: string;
		/** Opens a message that lands while the session is mid-turn. */
		openerMidTurn: string;
		/** Closes every peer message: the sender is another session, not the user, and grants nothing. */
		guard: string;
		/** After the guard of a mid-turn message. */
		midTurnHint: string;
		/** After the guard: how to reply. Empty when the session has no tool to reply with. */
		replyHint: string;
		/** After the reply hint of a message whose sender blocks for the answer. */
		askHint: string;
	};
	/** What the agent tools' words gain while peers are on, each appended to the tool's own text. */
	tools: {
		/** After `SendMessage`'s description. */
		sendMessage: string;
		/** After the description of `SendMessage`'s `to`. */
		sendMessageTo: string;
		/** After `list_agents`' description. */
		listAgents: string;
	};
}

/** Why the session's registry did not send: the mailbox's reasons, or the address names this session. */
export type SessionSendFailure = PeerSendFailure | { kind: "self"; name: string };

/** Why a `SendMessage` to a peer did not go out. */
export type PeerSendRefusal =
	| SessionSendFailure
	/** The address has no usable name after the prefix. */
	| { kind: "badName"; to: string }
	/** No peer registry runs in this session (the feature is off, or the session ends with its turn). */
	| { kind: "unavailable"; to: string };

/** One peer as `list_agents` rows it. */
export interface PeerRow {
	name: string;
	kind: PeerKind;
	status: PeerStatus;
	cwd: string;
	holding: boolean;
}

export function peerRow(record: PeerRecord): PeerRow {
	return { name: record.name, kind: record.kind, status: record.status, cwd: record.cwd, holding: record.holding === true };
}

const peerResultWords = (live: LiveTools) => {
	const relist = live.has("list_agents") ? " Call list_agents for the peers running now." : "";
	return {
		/** A message is in the peer's inbox. `answered`: it went out as the answer a blocked sender waits for. */
		sent: ({ name, kind, status, answered }: { name: string; kind: PeerKind; status: PeerStatus; answered: boolean }): string => {
			const where = `Message put in ${peerAddress(name)}'s inbox.`;
			if (answered) return `${where} It is the answer that sender was waiting for.`;
			if (kind === "cli") return `${where} It is a command-line caller: it reads the message when it next waits for mail.`;
			return `${where} That session is ${status} and has not read it yet. A reply arrives in this conversation as a peer message, so do not wait or poll for it.`;
		},
		refused: (refusal: PeerSendRefusal): string => {
			switch (refusal.kind) {
				case "notLive":
					return `No live peer is named "${refusal.name}".${refusal.live.length > 0 ? ` Live peers: ${refusal.live.map(peerAddress).join(", ")}.` : " No other peer is running."}${relist}`;
				case "self":
					return `${peerAddress(refusal.name)} is this session: a message to it would be a message to yourself.`;
				case "badName":
					return `"${refusal.to}" names no peer: a peer address is peer:<name>, copied from a peer row or from a peer message's from.${relist}`;
				case "unavailable":
					return `${refusal.to} cannot be reached: peer messaging is not running in this session (the feature is off, or this is a one-shot run that ends with its turn).`;
				case "tooLarge":
					return `The message is ${refusal.bytes} bytes and a peer message holds at most ${refusal.max}. Send a shorter one, or write the content to a file the other session can read and send its path.`;
				case "empty":
					return "A peer message needs text.";
				case "writeFailed":
					return `Could not write to ${peerAddress(refusal.name)}'s inbox: ${refusal.osMessage}`;
			}
		},
		/** The peers block of `list_agents`: this session's own address, then one row per live peer. */
		list: ({ self, peers }: { self: string; peers: PeerRow[] }): string => {
			const own = `This session is ${peerAddress(self)}: the address other sessions message it by.`;
			if (peers.length === 0) return `${own}\n\nNo other peer is running.`;
			const rows = peers.map((peer) => `  ${[peerAddress(peer.name), peer.kind === "cli" ? "command line" : "session", peer.holding ? "holding mail for its user" : peer.status, tildify(peer.cwd, homedir())].join("  ·  ")}`);
			return `${own}\n\nPeers (${peers.length}):\n${rows.join("\n")}`;
		},
	};
};

/** The base's peer words for the tools this session can have. */
export const peerResultText = forLive(peerResultWords);

/** The first line of a message, for a one-line notice: another process's text, so without its escape sequences and control characters. */
function firstLine(text: string, max = 80): string {
	const line = sanitizeDisplayText(text).trim().split("\n")[0] ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The notice a user sees when the runaway guard holds mail: what happened,
 * what waits, and the one action that lets it in.
 */
export function heldMailNotice({ waiting, limit, latest }: { waiting: number; limit: number; latest?: { from: string; text: string } }): string {
	const what = `${waiting} peer message${waiting === 1 ? " is" : "s are"} waiting`;
	const from = latest ? ` (latest from ${peerAddress(sanitizeDisplayText(latest.from))}: "${firstLine(latest.text)}")` : "";
	return `${what}${from}. ${brand.name} took ${limit} peer messages in a row without input from you, so it is holding new ones. Send any message here to let them in.`;
}
