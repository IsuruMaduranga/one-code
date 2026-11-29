/**
 * The agents a session can run: the definitions read from the project, the
 * user, plugins and the bundled catalog, the code-defined guide with the
 * setup its prompt lists, the built-in web-fetch agent while the session
 * offers it, and the rows every catalog the model reads is made of. Also
 * answers `/context`'s question of which agents are custom.
 */

import { VERSION_VAR } from "../../lib/app/app-launch.mjs";
import { INSTALL_METHOD_VAR } from "../../lib/app/app-launch.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { toolLive } from "../../lib/profile/profile.ts";
import os from "node:os";
import { join } from "node:path";
import { isPathAtOrUnder } from "../../lib/profile/paths.ts";
import { PACKAGE_ROOT } from "../../lib/core/package-root.ts";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AGENT_GROUPS_QUERY_CHANNEL, type AgentDefinition, type AgentGroupsQuery, agentFileSources, agentGroup, BUNDLED_AGENTS_DIR, discoverAgents } from "../../lib/agents/agent-catalog.ts";
import { defaultDiscoverRoots, discoverPlugins } from "../../lib/plugins/plugins.ts";
import { guideDocs } from "../../lib/agents/guide-docs.ts";
import { extensionVersion } from "../../lib/app/package-version.ts";
import { scanSkills } from "../../lib/plugins/skill-scan.ts";
import { type GuideInput, guideAgentDefinition, settingsSetup } from "./guide-agent.ts";
import { MCP_STATUS_CHANNEL, MCP_STATUS_REQUEST_CHANNEL, type McpServerStatus, type McpStatusEvent, type McpStatusKind } from "../../lib/plugins/mcp-status.ts";
import { projectConfigDirName } from "../../lib/profile/sources.ts";
import { instructionFileNames } from "../../lib/context/instructions.ts";
import { type AgentTools, subagentResultText } from "../../lib/agents/subagent-text.ts";

/** How the guide's setup list names a server that is not connected. */
const MCP_STATUS_LABELS: Record<McpStatusKind, string | undefined> = {
	connected: undefined,
	failed: "failed to connect",
	authNeeded: "needs authentication",
	connecting: "connecting",
	disabled: "disabled",
};

/**
 * `webFetchAgent` gives the built-in web-fetch agent's definition, or
 * undefined when the profile has none; `webFetchOffered` says whether the
 * session lists it now (lib/agents/web-fetch-agent.ts).
 */
export function createAgentCatalog(pi: ExtensionAPI, deps: { webFetchAgent: () => AgentDefinition | undefined; webFetchOffered: () => boolean }) {
	// The mcp extension answers a status request synchronously on the bus.
	let mcpStatus: McpServerStatus[] | undefined;
	pi.events.on(MCP_STATUS_CHANNEL, (data) => {
		mcpStatus = (data as McpStatusEvent).servers;
	});
	/** The configured servers now; empty when the mcp extension is not loaded. */
	const requestMcpStatus = (): McpServerStatus[] => {
		mcpStatus = undefined;
		pi.events.emit(MCP_STATUS_REQUEST_CHANNEL, {});
		return (mcpStatus as McpServerStatus[] | undefined) ?? [];
	};

	/**
	 * What the code-defined `one-code-guide`'s prompt lists (guide-agent.ts): the
	 * user's custom skills and agents, enabled plugins, MCP servers, installed pi
	 * packages and extensions, and pi's settings keys. Read only when a spawn
	 * reads the guide's prompt.
	 */
	const guideInput = (cwd: string, catalog: readonly AgentDefinition[], plugins: ReturnType<typeof discoverPlugins>): GuideInput => {
		const agentDir = getAgentDir();
		let settingsText: string | undefined;
		try {
			settingsText = readFileSync(join(agentDir, "settings.json"), "utf-8");
		} catch {
			// No settings file yet: no packages or keys to list.
		}
		let extensions: string[] = [];
		try {
			extensions = readdirSync(join(agentDir, "extensions")).filter((entry) => !entry.startsWith("."));
		} catch {
			// No user extensions directory.
		}
		// Every configured server, from the mcp extension's status snapshot: a
		// failed, disabled or resource-only server registers no tools.
		const mcpServers = requestMcpStatus().map((server) => ({ name: server.name, status: MCP_STATUS_LABELS[server.status] }));
		return {
			docs: guideDocs(),
			install: {
				shape: process.env[INSTALL_METHOD_VAR] ? "app" : "extension",
				method: process.env[INSTALL_METHOD_VAR],
				agentDir,
				version: process.env[VERSION_VAR] ?? extensionVersion(),
			},
			setup: {
				skills: scanSkills(cwd, os.homedir(), agentDir, plugins.skills).map((skill) => skill.name),
				agents: catalog.filter((agent) => agent.source !== "built-in" && !isPathAtOrUnder(agent.source, BUNDLED_AGENTS_DIR)).map((agent) => agent.name),
				plugins: plugins.enabledPlugins.map((plugin) => plugin.name),
				mcpServers,
				extensions,
				...settingsSetup(settingsText, PACKAGE_ROOT),
			},
			config: { instructionFiles: instructionFileNames(), configDir: projectConfigDirName() },
		};
	};

	// Plugin agents sit between bundled and user definitions, and are exposed
	// namespaced (`<plugin>:<agent>`) so two plugins can ship the same name.
	const agentSources = (cwd: string) => {
		const plugins = discoverPlugins(defaultDiscoverRoots(getAgentDir(), cwd));
		return { plugins, fileSources: agentFileSources(cwd, os.homedir(), plugins.agentDirs) };
	};
	type AgentSources = ReturnType<typeof agentSources>;

	/**
	 * `sources` when the caller already resolved them (the catalog stamp). The
	 * web-fetch agent is in the catalog only while it is offered, unless
	 * `resuming` (a finished run of it is resumed, whatever the session offers now).
	 */
	const loadAgents = (cwd: string, sources: AgentSources = agentSources(cwd), resuming = false) => {
		// The code-defined agents rank below every agent file, so one of the same
		// name replaces them.
		const { plugins, fileSources } = sources;
		// The prompt is built from the catalog it sits in, when a spawn reads it.
		let catalog: AgentDefinition[] = [];
		const guide = guideAgentDefinition(() => guideInput(cwd, catalog, plugins));
		const webFetch = resuming || deps.webFetchOffered() ? deps.webFetchAgent() : undefined;
		catalog = discoverAgents([...(guide ? [{ agents: [guide] }] : []), ...(webFetch ? [{ agents: [webFetch] }] : []), ...fileSources]);
		return catalog;
	};

	// /context asks which agents are custom, and from where (lib/agents/agent-catalog.ts agentGroup).
	// The answer is today's catalog: the row of an agent deleted since the request /context reads joins the row above it.
	pi.events.on(AGENT_GROUPS_QUERY_CHANNEL, (data) => {
		const query = data as AgentGroupsQuery;
		const home = os.homedir();
		const fork = /^- (\S+?): /.exec(subagentResultText().forkRow)?.[1];
		query.agents = [...loadAgents(query.cwd).map((agent) => ({ name: agent.name, group: agentGroup(agent, query.cwd, home) })), ...(fork ? [{ name: fork }] : [])];
	});

	/**
	 * What an agent may use, for its catalog row (the profile words the
	 * clause). Tools the session cannot have are left out: the agent cannot use
	 * them either way, and the row must not name them (lib/profile/live-tools.ts).
	 */
	const agentTools = (a: AgentDefinition): AgentTools => {
		const listed = (a.tools ?? []).filter(toolLive);
		const excluded = (a.excludeTools ?? []).filter(toolLive);
		if (a.tools && a.tools.length > 0) return { kind: "listed", tools: listed };
		if (excluded.length > 0) return { kind: "allExcept", tools: excluded };
		return { kind: "all", builtIn: a.source === "built-in" || isPathAtOrUnder(a.source, BUNDLED_AGENTS_DIR) };
	};

	/** One catalog row per agent, the shape every catalog the model reads uses. */
	const catalogLines = (agents: AgentDefinition[]): string[] =>
		agents.map((a) => subagentResultText().catalogRow({ name: a.name, description: a.description, tools: agentTools(a) }));

	/** The catalog rows with the fork's. */
	const describeAgents = (cwd: string, sources?: AgentSources): string[] => [...catalogLines(loadAgents(cwd, sources)), subagentResultText().forkRow];

	/**
	 * Catalog text for the injected spawn tool, cached per cwd: building a
	 * child's toolset must not re-scan the agent dirs on every spawn — a wide
	 * fan-out would pay the filesystem walk N times for a description most
	 * children never use. Fork is not listed (unavailable inside a child).
	 * Validation in execute() still loads fresh; only this string is pinned,
	 * which is what tool descriptions are anyway — static for the session.
	 */
	const childCatalogCache = new Map<string, string[]>();
	const childCatalog = (cwd: string): string[] => {
		// The web-fetch agent's row follows the session model's tier.
		const key = `${cwd}\0${deps.webFetchOffered()}`;
		let rows = childCatalogCache.get(key);
		if (rows === undefined) {
			rows = catalogLines(loadAgents(cwd));
			childCatalogCache.set(key, rows);
		}
		return rows;
	};

	return { agentSources, loadAgents, catalogLines, describeAgents, childCatalog };
}
