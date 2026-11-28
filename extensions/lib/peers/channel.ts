/**
 * How the agent tools reach the session's peer registry. The peers extension
 * owns the session's registration (its name, its open questions); the
 * subagents extension owns `SendMessage` and `list_agents`. Extensions share
 * no module state, so the tools ask over the session's event bus, and the
 * peers extension fills in the answer before `emit` returns. No answer means
 * no peer registry runs in this session: the feature is off, or the session
 * ends with its turn, or it is a child session.
 */

import { brandedId } from "../profile/brand.mjs";
import type { PeerSendFailure } from "./mailbox.ts";
import type { PeerKind, PeerStatus } from "./registry.ts";
import type { PeerRow } from "./text.ts";

export const PEER_SEND_CHANNEL = brandedId("peer-send");

export interface PeerSendRequest {
	/** The recipient's peer name (the address without its prefix). */
	to: string;
	text: string;
	/** Filled in by the peers extension. */
	outcome?:
		| { ok: true; name: string; kind: PeerKind; status: PeerStatus; answered: boolean }
		| { ok: false; failure: PeerSendFailure | { kind: "self"; name: string } };
}

export const PEER_LIST_CHANNEL = brandedId("peer-list");

export interface PeerListQuery {
	/** Filled in by the peers extension: this session's name and the other live peers. */
	listing?: { self: string; peers: PeerRow[] };
}

type Bus = { emit(channel: string, data: unknown): void };

/** Send to a peer through the session's registry; undefined when the session has none. */
export function requestPeerSend(events: Bus, to: string, text: string): PeerSendRequest["outcome"] {
	const request: PeerSendRequest = { to, text };
	events.emit(PEER_SEND_CHANNEL, request);
	return request.outcome;
}

/** This session's name and its live peers; undefined when the session has no registry. */
export function queryPeers(events: Bus): PeerListQuery["listing"] {
	const query: PeerListQuery = {};
	events.emit(PEER_LIST_CHANNEL, query);
	return query.listing;
}
