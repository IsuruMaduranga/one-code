/**
 * The profile's subagent words for the extension's modules (the runner, the
 * turn tracker, worktrees, run names, the agent catalog), which run inside
 * calls without the extension's own context. Fails closed (`requireText`)
 * when the profile has none. Workflow agents reach two of them too (an
 * unusable tools list, a refused worktree).
 */

import type { PeersText } from "../../lib/peers/text.ts";
import { requireText } from "../../lib/profile/profile.ts";
import type { SubagentsText } from "./text.ts";

export const subagentWords = (): SubagentsText => requireText("subagents");

/**
 * The words with what SendMessage and list_agents say about peers appended to
 * their own, while the `peers` feature is on. With no peer passages the words
 * come back as they are, so the tools send exactly the words they sent before.
 */
export function withPeerPassages(words: SubagentsText, peers: PeersText["tools"] | undefined): SubagentsText {
	if (!peers) return words;
	return {
		...words,
		sendMessageDescription: `${words.sendMessageDescription}${peers.sendMessage}`,
		sendMessageParams: { ...words.sendMessageParams, to: `${words.sendMessageParams.to}${peers.sendMessageTo}` },
		listAgentsDescription: `${words.listAgentsDescription}${peers.listAgents}`,
	};
}
