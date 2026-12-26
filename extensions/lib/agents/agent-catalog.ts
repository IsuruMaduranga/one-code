/**
 * Agent definition discovery (pure) — Claude Code's `.claude/agents/*.md`
 * layout: YAML frontmatter (name, description, tools, disallowedTools, model)
 * plus a system prompt body.
 *
 * Tool names in `tools`/`disallowedTools` are Claude Code's (`Read`, `Edit`,
 * `Bash`, `Grep`, `Glob`, `WebFetch`, …) in every real agent file, and pi's
 * allowlist is an exact-name set over pi's snake_case names — passing CC names
 * through verbatim gave the child NO tools at all (SUBAGENT-REVIEW H2). Both
 * lists are therefore normalized through the shared CC↔pi alias table at parse
 * time; pi names and `mcp__*` names pass through unchanged.
 *
 * Precedence: user (~/.claude/agents) < project (<cwd>/.claude/agents).
 * Subdirectories are searched recursively.
 */

import { activeProfile, catalogDir } from "../profile/profile.ts";
import { processState } from "../profile/process-state.ts";
import { type PiToolFilter, piRegisters } from "../profile/pi-tool-flags.ts";
import { readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseFrontmatterLoosely } from "../core/frontmatter.ts";
import { projectConfigDir, userConfigDir } from "../profile/sources.ts";
import { brandedId } from "../profile/brand.mjs";
import { isPathAtOrUnder } from "../profile/paths.ts";
import { SUBAGENT_HANDBACK } from "./subagent-handback.ts";
import { normalizeToolName } from "../rules/matcher.ts";
import { subagentResultText } from "./subagent-text.ts";
import { WEB_FETCH_AGENT, WEB_FETCH_AGENT_FILENAME } from "./web-fetch-agent.ts";

export interface AgentDefinition {
	name: string;
	description: string;
	/** Tool allowlist for the child (pi names); undefined means the child's defaults. */
	tools?: string[];
	/**
	 * Tool denylist (pi names): the child gets its default toolset MINUS these —
	 * Claude Code's "All tools except …" grant shape (its Explore/Plan agents),
	 * spelled `disallowedTools` in CC frontmatter; `excludeTools` is accepted as
	 * a synonym for definitions written against earlier One Code builds. Filters
	 * built-ins, extension tools, and injected custom tools alike (pi's
	 * excludeTools). Combinable with `tools`, though agents use one or the other.
	 */
	excludeTools?: string[];
	/** Model override (pi model id, e.g. "anthropic/claude-sonnet-5"). */
	model?: string;
	systemPrompt: string;
	source: string;
}

/** Visit every `.md` file under `dir`, at any depth, with its stats. */
function walkMarkdownFiles(dir: string, visit: (path: string, stats: Stats) => void): void {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return; // missing or unreadable directory: nothing to discover
	}
	for (const entry of entries) {
		const full = join(dir, entry);
		// A dangling symlink or an unreadable entry must not take the whole
		// catalog (and every Agent call) down with it — skip it (review L1).
		let stats: Stats;
		try {
			stats = statSync(full);
		} catch {
			continue;
		}
		if (stats.isDirectory()) {
			walkMarkdownFiles(full, visit);
		} else if (entry.endsWith(".md")) {
			visit(full, stats);
		}
	}
}

const fileStamp = (path: string, stats: Stats) => `${path}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;

/**
 * A stamp of the agent files `discoverAgents` would read from these sources:
 * each source, then each file's path, times and size. It changes when a file
 * is added, removed, renamed or written, so a catalog built from the sources
 * can be reused while the stamp holds, without reading or parsing any file.
 */
export function agentSourcesStamp(sources: Array<string | AgentSource>): string {
	const parts: string[] = [];
	for (const source of sources) {
		const { dir, namespace, bundled }: AgentSource = typeof source === "string" ? { dir: source } : source;
		parts.push(`${namespace ?? ""}@${dir}${bundled ? "\0bundled" : ""}`);
		walkMarkdownFiles(dir, (path, stats) => parts.push(fileStamp(path, stats)));
	}
	return parts.join("\n");
}

/**
 * Split one frontmatter tool string the way Claude Code does: on commas and
 * spaces, except inside a rule's parentheses, so `Bash(git push:*), Write` is
 * two entries and `Agent(worker, researcher)` is one.
 */
function splitToolSpecs(text: string): string[] {
	const specs: string[] = [];
	let current = "";
	let inParens = false;
	for (const char of text) {
		if (char === "(") inParens = true;
		else if (char === ")") inParens = false;
		else if ((char === "," || /\s/.test(char)) && !inParens) {
			if (current.trim()) specs.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) specs.push(current.trim());
	return specs;
}

/**
 * The tool a spec names. A rule-shaped entry (`Bash(git push:*)`) names its
 * whole tool: Claude Code grants or removes the entire tool for it in an agent
 * file, never only the rule's commands, so `disallowedTools: Bash(git push:*)`
 * removes `bash`. Anything that is not `Name(…)` is taken as a plain name.
 */
function specToolName(spec: string): string {
	const open = spec.indexOf("(");
	return open > 0 && spec.endsWith(")") ? spec.slice(0, open) : spec;
}

/**
 * A frontmatter tool list (comma string or YAML list) as pi tool names: Claude
 * Code spellings map through the alias table (`Glob` → `find`, `WebFetch` →
 * `web_fetch`, `Task` → `Agent`, …), pi names and `mcp__*` pass through,
 * rule-shaped entries reduce to their tool, duplicates collapse. A list that
 * contains `*` returns `["*"]`; `parseAgentFile` reads that as "all tools".
 * Exported for tests.
 */
export function parseToolList(raw: unknown): string[] | undefined {
	const entries =
		typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((t): t is string => typeof t === "string") : undefined;
	const specs = entries?.flatMap(splitToolSpecs);
	if (!specs || specs.length === 0) return undefined;
	if (specs.includes("*")) return ["*"];
	return [...new Set(specs.map((spec) => normalizeToolName(specToolName(spec))))];
}

/**
 * An agent file's `tools` allowlist. Claude Code reads a list containing `*`
 * as "all tools", the same as no list; kept as `["*"]` the allowlist matched
 * no tool and every spawn failed. A list that is there but empty (`tools: []`,
 * `tools:`) grants none; only a file without the key gets them all.
 */
function parseAllowlist(raw: unknown): string[] | undefined {
	if (raw === undefined) return undefined;
	const tools = parseToolList(raw) ?? [];
	return tools.includes("*") ? undefined : tools;
}

/**
 * An agent file's `model`. `inherit` (any case, any surrounding space) stays as
 * the word: Claude Code's "run on the session model", which the resolver
 * (lib/models/subagent-model.ts) reads as an explicit choice, ending the chain
 * on the session model. Dropped here it read as "no model given", and the
 * configured default or the automatic cheaper same-provider pick served instead.
 */
function agentModel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	return raw.trim().toLowerCase() === "inherit" ? "inherit" : raw;
}

type FileRegistration = "ordinary" | typeof WEB_FETCH_AGENT;
type ParsedAgentFile = { agent: AgentDefinition; registration: FileRegistration };

/** A registration marker describes the bundled file. Only the reader loader can assign built-in identity. */
function parseFile(path: string, content: string): ParsedAgentFile | undefined {
	const { frontmatter, body } = parseFrontmatterLoosely(content);
	const fm = frontmatter;
	const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : basename(path, ".md");
	if (!body.trim()) return undefined;

	// CC's key first; the One Code synonym merges in so neither spelling is lost.
	const disallowed = [...(parseToolList(fm.disallowedTools) ?? []), ...(parseToolList(fm.excludeTools) ?? [])];

	const agent: AgentDefinition = {
		name,
		description: typeof fm.description === "string" ? fm.description : "",
		tools: parseAllowlist(fm.tools),
		excludeTools: disallowed.length > 0 ? [...new Set(disallowed)] : undefined,
		model: agentModel(fm.model),
		systemPrompt: body.trim(),
		source: path,
	};
	const registration = name === WEB_FETCH_AGENT && fm.builtin === WEB_FETCH_AGENT ? WEB_FETCH_AGENT : "ordinary";
	return { agent, registration };
}

export function parseAgentFile(path: string, content: string): AgentDefinition | undefined {
	return parseFile(path, content)?.agent;
}

// Both catalog consumers inspect the bundled reader. Share its parse across extension instances until it changes.
function readParsedFile(path: string, stats?: Stats): ParsedAgentFile | undefined {
	const read = () => parseFile(path, readFileSync(path, "utf-8"));
	if (path !== BUNDLED_WEB_FETCH_FILE) return read();
	const cache = processState<{ entry?: { stamp: string; parsed: ParsedAgentFile } }>("agents:bundled-web-fetch", () => ({}));
	const stamp = fileStamp(path, stats ?? statSync(path));
	if (cache.entry?.stamp === stamp) return cache.entry.parsed;
	const parsed = read();
	cache.entry = parsed?.registration === WEB_FETCH_AGENT ? { stamp, parsed } : undefined;
	return parsed;
}

/** A missing, unreadable, empty or differently registered file contributes no definition. */
export function readAgentFile(path: string, registration?: FileRegistration, stats?: Stats): AgentDefinition | undefined {
	try {
		const parsed = readParsedFile(path, stats);
		return registration && parsed?.registration !== registration ? undefined : parsed?.agent;
	} catch {
		return undefined;
	}
}

/**
 * Lowest to highest precedence: the catalog bundled with this package, then the
 * user's `~/.claude/agents`, then the project's `.claude/agents` (`~/.onecode`
 * and `.onecode` in independent mode, lib/profile/sources.ts). A user or project
 * definition with the same name replaces a bundled one.
 */
export function agentDirs(cwd: string, home: string, bundled?: string): string[] {
	return [...(bundled ? [bundled] : []), join(userConfigDir(home), "agents"), join(projectConfigDir(cwd), "agents")];
}

/** The profile's agent files (One Code's: general-purpose, explore, plan, …); `general-purpose` is the Agent tool's default. */
export const BUNDLED_AGENTS_DIR = catalogDir("agents");
export const BUNDLED_WEB_FETCH_FILE = join(BUNDLED_AGENTS_DIR, WEB_FETCH_AGENT_FILENAME);

/**
 * Load bundled definitions first, followed by plugin, user and project files.
 * Workflows resolve named definitions from the same sources. The delegation
 * tool also offers the guide and the conditional web-fetch reader. An ordinary
 * user or project file of the same name keeps its usual precedence.
 */
export function agentFileSources(cwd: string, home: string, pluginAgentDirs: readonly (string | AgentSource)[], bundledDir = BUNDLED_AGENTS_DIR): Array<string | AgentSource> {
	const bundled = { dir: bundledDir, bundled: true };
	return [bundled, ...pluginAgentDirs, ...agentDirs(cwd, home)];
}

/**
 * Asks the Agent tool's extension for its catalog's rows (`/context`):
 * the emitter passes `{ cwd }` and reads back `agents`, left unset when no
 * extension answers.
 */
export const AGENT_GROUPS_QUERY_CHANNEL = brandedId("agent-groups-query");

export interface AgentGroupsQuery {
	cwd: string;
	/** Every row name of the agent listing (the fork's included), with a group for a custom agent. */
	agents?: Array<{ name: string; group?: string }>;
}

/** Each row of the agent listing by name, with a custom agent's group (undefined for a built-in row); empty when no extension answers. */
export function queryAgentGroups(events: { emit(channel: string, data: unknown): void }, cwd: string): Map<string, string | undefined> {
	const query: AgentGroupsQuery = { cwd };
	events.emit(AGENT_GROUPS_QUERY_CHANNEL, query);
	return new Map((query.agents ?? []).map((agent) => [agent.name, agent.group]));
}

/**
 * Claude Code's `/context` group for an agent: Project or User by the folder
 * its file sits in, `Plugin (<name>)` for a plugin's, and undefined for a
 * built-in one (the bundled catalog, or defined in code).
 */
export function agentGroup(agent: AgentDefinition, cwd: string, home: string, bundled = BUNDLED_AGENTS_DIR): string | undefined {
	const file = agent.source;
	if (file === "built-in" || isPathAtOrUnder(file, bundled)) return undefined;
	const [user, project] = agentDirs(cwd, home);
	// User first: started in the home directory, the two folders are one, and its agents are the user's.
	if (isPathAtOrUnder(file, user)) return "User";
	if (isPathAtOrUnder(file, project)) return "Project";
	const at = agent.name.indexOf(":");
	return at > 0 ? `Plugin (${agent.name.slice(0, at)})` : "Plugin";
}

/** A directory whose agents are exposed as `<namespace>:<name>` (plugins). */
export interface AgentSource {
	dir: string;
	namespace?: string;
	/** The product catalog can contain the explicitly registered web-fetch reader. */
	bundled?: boolean;
}

/** Definitions registered separately from file discovery. Keeping each object preserves the guide's lazy prompt. */
export interface CodeAgents {
	agents: readonly AgentDefinition[];
}

/** Later sources override earlier ones on name collisions. */
export function discoverAgents(sources: Array<string | AgentSource | CodeAgents>): AgentDefinition[] {
	const byName = new Map<string, AgentDefinition>();
	for (const source of sources) {
		if (typeof source !== "string" && "agents" in source) {
			for (const agent of source.agents) byName.set(agent.name, agent);
			continue;
		}
		const { dir, namespace, bundled }: AgentSource = typeof source === "string" ? { dir: source } : source;
		const readerFile = bundled ? join(dir, WEB_FETCH_AGENT_FILENAME) : undefined;
		walkMarkdownFiles(dir, (file, stats) => {
			const agent = readAgentFile(file, file === readerFile ? "ordinary" : undefined, stats);
			if (!agent) return;
			const name = namespace ? `${namespace}:${agent.name}` : agent.name;
			byName.set(name, { ...agent, name });
		});
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Tools a child cannot function without, re-added when an agent file's `tools`
 * allowlist omits them: pi's allowlist filters built-ins, extension tools AND
 * injected custom tools by exact name, so a CC-style `tools: Read, Grep` would
 * otherwise also strip the child's report channels (`SendMessage` → main and
 * the final `SubagentHandback`), its deferred-tool loader and the runtime's
 * `structured_output`. Claude Code's allowlist never strips its own plumbing
 * either.
 */
export const ALLOWLIST_ESSENTIALS = ["SendMessage", SUBAGENT_HANDBACK, "tool_search", "structured_output"];

/** Apply an agent's allowlist to pi's `tools` option, keeping the essentials. */
export function childToolAllowlist(tools: string[] | undefined): string[] | undefined {
	if (!tools) return undefined;
	return [...new Set([...tools, ...ALLOWLIST_ESSENTIALS])];
}

/**
 * The names of an agent's `tools` allowlist that pi actually registered. Empty
 * means the list named no real tool (CC spellings that missed the alias table,
 * typos), which must fail loud rather than run a tool-less agent that
 * "completes" with an excuse. Judged against the agent's OWN list — an agent
 * that deliberately lists only `SendMessage` is narrow, not broken.
 */
export function usableAllowlistedTools(registered: string[], allowlist: string[]): string[] {
	const available = new Set(registered);
	return allowlist.filter((name) => available.has(name));
}

/** The child's own report channels, never tools of the session: pi's tool flags leave them alone, but for an `--exclude-tools` pattern that matches one (agentToolOptions). */
export const CHILD_REPORT_CHANNELS: readonly string[] = [SUBAGENT_HANDBACK, "structured_output"];

/** The registry filter pi's tool flags made for this session, which every child follows. */
const childFlags = (): PiToolFilter | undefined => activeProfile().launchTools;

/**
 * pi's session tool options for a named agent: its allowlist with the child's
 * plumbing re-added, and its denylist. The one builder both runners use (the
 * subagent runner and the workflow runner), so an agent file means the same
 * thing wherever it runs; the workflow runner once passed the raw allowlist and
 * no denylist, which stripped `structured_output` and ignored `disallowedTools`
 * (SUBAGENTS-WORKFLOWS-REVIEW-2026-09-26 H2, H3).
 *
 * pi's `--tools`, `--exclude-tools` and `--no-tools` restrict a child as they
 * restrict this session: its tools are its own minus every tool the flags
 * removed, and the flags never add one its own list leaves out. A fork too:
 * its requests carry this session's tools (agents/subagents/fork-cache.ts),
 * and without the flags its tool_search could load one this session left out.
 * The child's report channels (`CHILD_REPORT_CHANNELS`) are never the
 * session's tools, so the flags keep them, except under an `--exclude-tools`
 * pattern that matches one (see below).
 */
export function agentToolOptions(agent: AgentDefinition | undefined): { tools?: string[]; excludeTools?: string[] } {
	const flags = childFlags();
	const allowed = flags?.allowed;
	let tools = childToolAllowlist(agent?.tools);
	if (allowed) {
		// The agent's own names the allowlist keeps, or the allowlist itself for an agent that lists none.
		const own = agent?.tools ? agent.tools.filter((name) => piRegisters({ allowed }, name)) : allowed;
		tools = [...new Set([...own, ...ALLOWLIST_ESSENTIALS.filter((name) => CHILD_REPORT_CHANNELS.includes(name) || piRegisters({ allowed }, name))])];
	}
	// The profile's disabled tools join pi's own excludeTools, which filters
	// built-ins, extension tools and injected custom tools (shared MCP tools)
	// alike (lib/profile/profile.ts); so do the flags' entries, but one that
	// names a report channel exactly. A pattern stays even when it matches a
	// report channel: pi's denylist takes no exceptions, and dropping the
	// pattern would hand the child every other tool it removed from this
	// session. The child then loses that channel too: a subagent's result
	// falls back to its final message.
	const excludedByFlags = (flags?.excluded ?? []).filter((entry) => !CHILD_REPORT_CHANNELS.includes(entry));
	const added = [...activeProfile().disabledTools, ...excludedByFlags];
	const exclude = added.length > 0 ? [...new Set([...(agent?.excludeTools ?? []), ...added])] : agent?.excludeTools;
	return { tools, excludeTools: exclude };
}

/**
 * The tools an agent's own `tools` list names that pi's tool flags removed
 * from this session, so the child starts without them; empty for an agent
 * that lists none (a fork has no agent file).
 */
export function toolsRemovedByFlags(agent: AgentDefinition | undefined): string[] {
	const flags = childFlags();
	return flags && agent?.tools ? agent.tools.filter((name) => !piRegisters(flags, name)) : [];
}

/** The shared MCP tools a child gets: the ones pi's tool flags kept in this session (pi's MCP rule, lib/profile/pi-tool-flags.ts). */
export function childMcpTools<T extends { name: string }>(tools: readonly T[], agent: AgentDefinition | undefined): T[] {
	// An allowlist keeps the session's MCP tools beside the tools it names; an empty one asks for no tool at all.
	if (agent?.tools?.length === 0) return [];
	const flags = childFlags();
	return flags ? tools.filter((tool) => piRegisters(flags, tool.name)) : [...tools];
}

/**
 * The fail-loud error for an agent whose `tools` allowlist matched no tool the
 * session registered, or undefined when the agent is usable. pi drops unknown
 * names silently, so without this the agent would run with no tools and
 * "complete" with an excuse.
 */
export function unusableAllowlistError(agent: AgentDefinition | undefined, registered: string[]): string | undefined {
	// No list, or one that is empty on purpose.
	if (!agent?.tools?.length) return undefined;
	// A tool pi's flags removed is missing on purpose: an agent left with none of its own still starts.
	const removed = toolsRemovedByFlags(agent);
	const wanted = agent.tools.filter((name) => !removed.includes(name));
	if ((removed.length > 0 && wanted.length === 0) || usableAllowlistedTools(registered, wanted).length > 0) return undefined;
	return subagentResultText().unusableTools({ name: agent.name, tools: wanted });
}
