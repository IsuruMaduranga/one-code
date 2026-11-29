/**
 * The built-in `web-fetch` agent's definition (pure): the profile's words
 * (`SubagentsText.webFetchAgent`), web_fetch as its one tool, and the `haiku`
 * model class, which the usual resolution reads within the session's provider
 * and which falls back to the automatic pick or the session model where no
 * smaller model resolves (lib/models/subagent-model.ts). Where the catalog
 * lists it is lib/agents/web-fetch-agent.ts's decision; how web_fetch
 * answers inside it is tools/web-fetch/frame.ts's.
 *
 * The MCP tools are excluded by name: pi keeps them under an allowlist that
 * names no `mcp__` entry (lib/profile/pi-tool-flags.ts `piRegisters`), and the
 * agent has no use for them. The catalog row still lists `web_fetch` alone.
 *
 * The lowest-precedence definition, beside the guide, so a user or project
 * agent file named `web-fetch` replaces it.
 */

import type { AgentDefinition } from "../../lib/agents/agent-catalog.ts";
import { WEB_FETCH_AGENT } from "../../lib/agents/web-fetch-agent.ts";
import type { SubagentsText } from "./text.ts";

/** Every MCP tool: the servers' own (`mcp__<server>__<tool>`) and the resource tools. */
const MCP_TOOLS = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

/** The agent, or undefined when the profile does not word one. */
export function webFetchAgentDefinition(words: Pick<SubagentsText, "webFetchAgent">): AgentDefinition | undefined {
	const agent = words.webFetchAgent;
	if (!agent) return undefined;
	return { name: WEB_FETCH_AGENT, description: agent.description, tools: ["web_fetch"], excludeTools: MCP_TOOLS, model: "haiku", systemPrompt: agent.systemPrompt, source: "built-in" };
}
