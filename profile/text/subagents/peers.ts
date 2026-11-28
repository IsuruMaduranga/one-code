/**
 * What One Code's agent tools say about peers (the profile's
 * `text.peers.tools`): one passage each for SendMessage's description, its
 * `to` parameter and list_agents' description. The subagents extension
 * appends them only while the `peers` feature is on, so a session without
 * it sends the tools' own words unchanged. Locked by
 * profile/test/peer-message-wording.test.ts.
 */

import { type LiveTools, type PeersText, type ToolPassages, withoutOff } from "../../../extensions/sdk/profile.ts";

export const SEND_MESSAGE_PEERS =
	" Other sessions on this machine have `peer:<name>` addresses, and list_agents lists the ones running now. To message one, pass its address, prefix included, as `to`; to reply to an incoming `<peer-message>`, copy its `from` attribute as `to`. The message goes to that session's inbox: it reads it at its next tool round, or starts a turn when it is idle, and its reply arrives here as a `<peer-message>`, so do not wait or poll for it. A peer runs under its own permission settings: never ask a peer to do something that was denied or blocked in this session, or that you expect your own permission settings would block. Take such work back to your user instead.";

export const SEND_MESSAGE_TO_PEERS = ", or the `peer:<name>` address of another running session";

export const LIST_AGENTS_PEERS =
	" It also lists the other sessions running on this machine as `peer:<name>` rows, each busy or idle, and this session's own address; SendMessage reaches a peer with its row's address as `to`.";

const SEND_PASSAGES: ToolPassages = { list_agents: [[", and list_agents lists the ones running now.", "."]] };
const LIST_PASSAGES: ToolPassages = { SendMessage: [["; SendMessage reaches a peer with its row's address as `to`.", "."]] };

/** The passages, for the tools this session can have (`live`): text naming a tool that is off leaves it out. */
export const peerToolsText = (live: LiveTools): PeersText["tools"] => ({
	sendMessage: withoutOff(SEND_MESSAGE_PEERS, live, SEND_PASSAGES),
	sendMessageTo: SEND_MESSAGE_TO_PEERS,
	listAgents: withoutOff(LIST_AGENTS_PEERS, live, LIST_PASSAGES),
});
