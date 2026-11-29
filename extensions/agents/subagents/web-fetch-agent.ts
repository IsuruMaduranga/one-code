/**
 * The built-in `web-fetch` agent's definition (pure): the profile's words
 * (`SubagentsText.webFetchAgent`), web_fetch as its one tool, and the `haiku`
 * model class, which the usual resolution reads within the session's provider
 * and which falls back to the automatic pick or the session model where no
 * smaller model resolves (lib/models/subagent-model.ts). Where the catalog
 * lists it is lib/agents/web-fetch-agent.ts's decision; how web_fetch
 * answers inside it is tools/web-fetch/frame.ts's.
 *
 * The lowest-precedence definition, beside the guide, so a user or project
 * agent file named `web-fetch` replaces it.
 */

import type { AgentDefinition } from "../../lib/agents/agent-catalog.ts";
import { WEB_FETCH_AGENT } from "../../lib/agents/web-fetch-agent.ts";
import type { SubagentsText } from "./text.ts";

/** The agent, or undefined when the profile does not word one. */
export function webFetchAgentDefinition(words: Pick<SubagentsText, "webFetchAgent">): AgentDefinition | undefined {
	const agent = words.webFetchAgent;
	if (!agent) return undefined;
	return { name: WEB_FETCH_AGENT, description: agent.description, tools: ["web_fetch"], model: "haiku", systemPrompt: agent.systemPrompt, source: "built-in" };
}
