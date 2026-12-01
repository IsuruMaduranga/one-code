/**
 * Load the profile's web-fetch reader for conditional registration beside
 * the guide. Only this copy gets the built-in identity that selects page
 * mode in the child. An ordinary catalog file can override it by name.
 */

import { type AgentDefinition, BUNDLED_WEB_FETCH_FILE, readAgentFile } from "../../lib/agents/agent-catalog.ts";
import { WEB_FETCH_AGENT, WEB_FETCH_AGENT_FILENAME } from "../../lib/agents/web-fetch-agent.ts";
import { PI_MCP_TOOL_EXCLUSIONS, piRegisters } from "../../lib/profile/pi-tool-flags.ts";
import type { SubagentsText } from "./text.ts";

export function webFetchAgentDefinition(
	words: Pick<SubagentsText, "webFetchAgent">,
	file = BUNDLED_WEB_FETCH_FILE,
): AgentDefinition | undefined {
	const reader = words.webFetchAgent;
	if (!reader) return undefined;
	if ("systemPrompt" in reader) {
		return {
			name: WEB_FETCH_AGENT,
			description: reader.description,
			systemPrompt: reader.systemPrompt,
			tools: ["web_fetch"],
			excludeTools: [...PI_MCP_TOOL_EXCLUSIONS],
			model: "haiku",
			source: "built-in",
		};
	}
	if (reader.file !== WEB_FETCH_AGENT_FILENAME) return undefined;
	const definition = readAgentFile(file, WEB_FETCH_AGENT);
	if (definition?.tools?.length !== 1 || definition.tools[0] !== "web_fetch") return undefined;
	if (!piRegisters({ excluded: definition.excludeTools }, "web_fetch")) return undefined;
	return {
		...definition,
		description: reader.describe?.(definition.description) ?? definition.description,
		excludeTools: [...new Set([...(definition.excludeTools ?? []), ...PI_MCP_TOOL_EXCLUSIONS])],
		source: "built-in",
	};
}
