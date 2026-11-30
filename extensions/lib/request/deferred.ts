/**
 * Deferred-tool registry — Claude Code's ToolSearch mechanism.
 *
 * Tools registered here stay inactive at session start; the model discovers
 * them with `tool_search`, which activates matches additively so pi can use
 * native deferred loading (Anthropic `defer_loading` / OpenAI `tool_search_call`)
 * and keep the cached prompt prefix intact.
 *
 * Any extension can defer its own tools by emitting on DEFER_CHANNEL with
 * `{ name, keywords?, hint? }` while extensions are loading (before session_start).
 */

import { brandedId } from "../profile/brand.mjs";
import { createHash } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { toolResultsOnBranch } from "./branch-restore.ts";
import { acceptsAnthropicWire, anthropicModelId } from "../models/model-policy.ts";
import { isClaudeFamilyModel } from "../models/model-family.ts";
import { parseClaudeId } from "../profile/claude-id.ts";
import { leadingToolsItem, toolsItemFor } from "./ledger/wire.ts";
import { anthropicWireCallId, RESPONSES_APIS } from "./system-role.ts";
import { normalizeToolName } from "../rules/matcher.ts";

import { MCP_RESOURCE_TOOLS } from "./deferrable-tools.ts";
import { deferTool, type DeferRequest } from "./deferred-channel.ts";
import { LOADED_SENTENCE, toolSearchResultText } from "./tool-search-text.ts";

export { DEFER_CHANNEL, deferBaseTool, deferTool, type DeferRequest } from "./deferred-channel.ts";

/**
 * Take a deferred tool out of this session's surface (`{ name }`): it leaves the
 * deferred registry and the active set, so no request carries it and
 * `tool_search` cannot load it. An extension withholds its own tool when the
 * session model must not have it (the task tools on frontier models) and
 * re-emits DEFER_CHANNEL to bring it back after a model change. Before the
 * first request the standing listing is rewritten without it; after that the
 * listing stays frozen and a load reports "not found" (tool-search/announce.ts).
 * `missText`, when given, is what a call to the withheld tool is told in place
 * of the general withdrawn-tool note: where the tool's work goes instead.
 */
export const WITHHOLD_CHANNEL = brandedId("withhold-tool");

/** What WITHHOLD_CHANNEL carries. */
export interface WithholdRequest {
	name: string;
	missText?: string;
}


/**
 * Ask the session's tool-search which tools it defers: emit a `DeferredQuery`
 * and it adds one request per deferred tool. A subagent defers the same tools
 * its parent injects into it (MCP, cron, SendMessage), whose owners run only
 * in the parent.
 */
export const DEFERRED_QUERY_CHANNEL = brandedId("deferred-query");

export interface DeferredQuery {
	tools: DeferRequest[];
}

/** The tools this session defers, as its tool-search answers DEFERRED_QUERY_CHANNEL (none without one). */
export function queryDeferred(events: { emit(channel: string, data: unknown): void }): DeferRequest[] {
	const query: DeferredQuery = { tools: [] };
	events.emit(DEFERRED_QUERY_CHANNEL, query);
	return query.tools;
}

/**
 * The tools a child gets from its parent rather than its own extensions: the
 * shared MCP tools (`mcp__*` and the three resource tools, which no child
 * extension owns) and `extra`, the ones the caller injects by name (the spawn
 * and cron tools). A shared tool left out here is declared up front in every
 * child while its parent keeps it behind `tool_search`; in a fork that puts
 * tools after the parent's and the fork misses the parent's prompt cache.
 */
export function injectedByParent(extra: readonly { name: string }[]): (name: string) => boolean {
	const names = new Set<string>([...MCP_RESOURCE_TOOLS, ...extra.map((tool) => tool.name)]);
	return (name) => name.startsWith("mcp__") || names.has(name);
}

/**
 * An inline child extension that defers, at load, the parent's deferral of each
 * tool `injected` names, whose owners run only in the parent. A tool the
 * child's own extensions own stays theirs to defer or withhold per the child's
 * model.
 */
export function deferLikeParentExtension(parentDeferred: readonly DeferRequest[], injected: (name: string) => boolean) {
	return (pi: { events: { emit(channel: string, data: unknown): void } }) => {
		for (const request of parentDeferred) if (injected(request.name)) deferTool(pi.events, request);
	};
}

export interface SearchableTool {
	name: string;
	description: string;
	keywords: string[];
}

/**
 * An owner's hint as one listing line: every run of whitespace, line breaks
 * included, becomes one space, so it cannot read as another tool; blank is no hint.
 */
const oneLineHint = (hint: string | undefined): string | undefined => hint?.replace(/\s+/g, " ").trim() || undefined;

export class DeferredRegistry {
	/** Per tool: its keywords, and the hint its owner gave (`DeferRequest.hint`; a later one replaces it). */
	private entries = new Map<string, { keywords: string[]; hint?: string }>();

	add(request: DeferRequest): void {
		if (!request?.name) return;
		const existing = this.entries.get(request.name);
		const keywords = [...new Set([...(existing?.keywords ?? []), ...(request.keywords ?? [])])];
		const hint = oneLineHint(request.hint) || existing?.hint;
		this.entries.set(request.name, hint ? { keywords, hint } : { keywords });
	}

	get names(): string[] {
		return [...this.entries.keys()];
	}

	keywordsFor(name: string): string[] {
		return this.entries.get(name)?.keywords ?? [];
	}

	/** The owner's listing hint for a tool, if it gave one. */
	hintFor(name: string): string | undefined {
		return this.entries.get(name)?.hint;
	}

	/** Every deferred tool as the request that defers it, in registration order. */
	requests(): DeferRequest[] {
		return [...this.entries].map(([name, { keywords, hint }]) => ({ name, keywords, ...(hint ? { hint } : {}) }));
	}

	has(name: string): boolean {
		return this.entries.has(name);
	}

	remove(name: string): boolean {
		return this.entries.delete(name);
	}
}

// The one registry instance is constructed by its owner (request/tool-search/index.ts):
// a shared export here would be a distinct object in every other extension's
// jiti module graph, and a tool deferred through that copy would steer nothing.

/** The listing's profile words: a hint per tool, and the closing paragraph. */
export interface ListingWords {
	listingHints?: Readonly<Record<string, string | undefined>>;
	/** Per tool, the hint a request to a model outside the Claude family carries in place of its `listingHints` entry. */
	listingHintsOtherModels?: Readonly<Record<string, string | undefined>>;
	listingClose?: string;
}

/**
 * The listing words a request to `model` carries. A hint written for Claude
 * can read as an order to another model (a GPT model entered plan mode unasked
 * on an ordinary task), so outside the Claude family a profile's per-tool
 * override replaces that tool's hint. A Claude-family model, or a session with
 * no model yet, gets the words unchanged (the same object).
 */
export function listingWordsFor(words: ListingWords, model: { provider?: string; id?: string } | undefined): ListingWords {
	const other = words.listingHintsOtherModels;
	if (!other || !model?.provider || !model.id || isClaudeFamilyModel({ provider: model.provider, id: model.id })) return words;
	const overrides = Object.entries(other).filter(([, hint]) => hint !== undefined);
	if (overrides.length === 0) return words;
	return { ...words, listingHints: { ...words.listingHints, ...Object.fromEntries(overrides) } };
}

/** A tool owner's own listing hint (`DeferRequest.hint`), by name. */
export type OwnerHints = (name: string) => string | undefined;

/**
 * One listing line: the name, then the profile's hint, or else the tool
 * owner's. A profile entry always wins; an empty one lists the bare name.
 */
const listingLine = (name: string, words: ListingWords, ownerHints?: OwnerHints): string => {
	const profile = words.listingHints;
	const hint = profile && Object.hasOwn(profile, name) && profile[name] !== undefined ? profile[name] : ownerHints?.(name);
	return hint ? `${name}: ${hint}` : name;
};

/**
 * The every-turn reminder telling the model which tools exist but are not
 * loaded — Claude Code's shape: one fixed sentence, then one line per tool,
 * its name and, for a tool the profile (or else its owner) has a hint for,
 * one line on when to load it, then the profile's closing paragraph. No schemas or full
 * descriptions: the model searches by keyword through `tool_search` (which
 * does see descriptions); the description form grew by several KB per MCP
 * server and was the single largest block after `# claudeMd`. The head is
 * CC's with our tool name and our dispatcher's actual error text; it stays
 * byte-identical after a load (as CC's does) so the cached prefix holds — a
 * loaded tool is simply callable, and the sentence says as much.
 */
export function deferredReminderText(
	tools: Array<Pick<SearchableTool, "name"> & Partial<SearchableTool>>,
	words: ListingWords = {},
	ownerHints?: OwnerHints,
): string {
	const listing = [toolSearchResultText.listingHead, ...tools.map((t) => listingLine(t.name, words, ownerHints))].join("\n");
	return words.listingClose ? `${listing}\n\n${words.listingClose}` : listing;
}

/**
 * The one-shot that announces deferred tools which registered AFTER the first
 * request went out (a slow MCP connect, a reconnect, a plugin install). The
 * standing listing on message 1 is frozen once cached (tool-search/announce.ts);
 * this rides the tail instead, so the cached prefix holds.
 */
export function deferredAddendumText(added: readonly string[], words: ListingWords = {}, ownerHints?: OwnerHints): string {
	return [toolSearchResultText.addendumHead, ...added.map((name) => listingLine(name, words, ownerHints))].join("\n");
}

/**
 * The one-shot that says deferred tools the conversation was told about are
 * gone (their MCP server disconnected or was removed, a resume without it).
 * The earlier listing or addendum stays in the history as sent, and so may
 * the tool's declaration, so without this the model calls it and gets "Tool
 * not found".
 */
export function deferredRemovedText(removed: readonly string[]): string {
	return [toolSearchResultText.removedHead, ...removed].join("\n");
}

/** The loader every deferred tool sits behind. */
export const TOOL_SEARCH = "tool_search";

/**
 * Whether deferral applies at all: `tool_search` is among pi's registered
 * tools. A `--tools` allowlist that leaves it out (or `--exclude-tools
 * tool_search`) unregisters it, and since pi 1.0.4 the allowlist keeps the
 * `mcp__*` tools registered unless an entry names one (findings §66). Without
 * the loader nothing can be loaded, so no tool is deferred or listed: the
 * tools the allowlist kept stay as pi activated them.
 */
export function deferralEnabled(tools: readonly { name: string }[]): boolean {
	return tools.some((tool) => tool.name === TOOL_SEARCH);
}

/**
 * Whether Anthropic accepts client-side `tool_reference` blocks for this model,
 * with the model's own compat flag winning: first-party Anthropic (or a
 * provider whose profile entry lists `tool-references`), Claude 4.5
 * or newer, Haiku 4.5 and later Haikus included (they take references with no
 * beta, and an eager append there rewrites the whole cache: findings §55 P4
 * for Haiku 4.5, §67 for Haiku 5.5). Older Haikus stay out.
 */
export function supportsToolReferences(
	model: { provider?: string; id?: string; compat?: { supportsToolReferences?: boolean } } | undefined,
): boolean {
	if (!model) return false;
	if (typeof model.compat?.supportsToolReferences === "boolean") return model.compat.supportsToolReferences;
	const id = acceptsAnthropicWire(model, "tool-references") ? anthropicModelId(model) : undefined;
	if (id === undefined) return false;
	const version = parseClaudeId(id);
	return version !== undefined && (version.major > 4 || (version.major === 4 && (version.minor ?? 0) >= 5));
}

/** The slice of pi's ToolInfo the deferred definitions need. */
export interface DeferrableToolInfo {
	name: string;
	description?: string;
	parameters?: { properties?: unknown; required?: unknown };
}

/** The `tool_search` calls that loaded tools: each call's id → the names it loaded. */
export type ToolSearchLoads = ReadonlyMap<string, readonly string[]>;

/**
 * Every load recorded on a session branch: a `tool_search` result whose
 * persisted `details.added` names the tools it activated. Read once at
 * session start (a resumed session's earlier loads); loads made during the
 * session are captured at the call itself.
 */
export function toolSearchLoads(branch: readonly SessionEntry[]): Map<string, string[]> {
	const loads = new Map<string, string[]>();
	for (const message of toolResultsOnBranch(branch, TOOL_SEARCH_NAMES)) {
		const added = (message.details as { added?: unknown } | undefined)?.added;
		if (!Array.isArray(added)) continue;
		const names = added.filter((n): n is string => typeof n === "string");
		if (names.length > 0) loads.set(message.toolCallId, names);
	}
	return loads;
}
const TOOL_SEARCH_NAMES: ReadonlySet<string> = new Set([TOOL_SEARCH]);

/**
 * The tools `entries` use: loaded by a `tool_search` result in them (`loads`,
 * their `toolSearchLoads`), or called by an assistant message in them. A call
 * the dispatcher failed as "Tool <name> not found" does not count: the tool
 * was not loaded, and the miss steers the model to `tool_search` to load it.
 */
export function toolsInUse(entries: readonly SessionEntry[], loads: ToolSearchLoads = toolSearchLoads(entries)): Set<string> {
	const inUse = new Set([...loads.values()].flat());
	const missed = new Set<string>();
	for (const entry of entries) {
		const message = entry.type === "message" ? (entry.message as { role?: string; toolCallId?: unknown; isError?: unknown }) : undefined;
		if (message?.role === "toolResult" && message.isError === true && typeof message.toolCallId === "string" && toolNotFoundName(resultText(message))) missed.add(message.toolCallId);
	}
	for (const entry of entries) {
		const message = entry.type === "message" ? (entry.message as { role?: string; content?: unknown }) : undefined;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content as Array<{ type?: string; id?: unknown; name?: unknown }>) {
			if (block?.type === "toolCall" && typeof block.name === "string" && !(typeof block.id === "string" && missed.has(block.id))) inUse.add(block.name);
		}
	}
	return inUse;
}

/** Why a deferred tool is callable without a fresh `tool_search` load. */
export interface CallableReasons {
	/** Loaded by a `tool_search` result in context, or called in context: its history names it. */
	inUse: ReadonlySet<string>;
	/** Announced callable by a `tool_addition` in the current epoch (the ledger's told facts). */
	toldCallable: ReadonlySet<string>;
	/** Declared eagerly by the recorded head the next request starts from: it stays declared, so it stays callable. */
	declaredEager: ReadonlySet<string>;
	/** Announced callable by the next request itself: loadable and untold inside an epoch, on a model that takes `tool_addition`. */
	announcing: ReadonlySet<string>;
}

/**
 * The deferred tools that are callable now, derived from the branch, the model
 * and the registry (lifecycle-grid-hunt design.md section 6): every other
 * deferred tool is inactive, whoever activated it. One function decides, so a
 * resume, `/reload`, `/tree`, a compaction, a model switch and a late defer
 * cannot disagree with what the wire declares and what the model was told.
 */
export function callableDeferredTools(deferred: Iterable<string>, reasons: CallableReasons): Set<string> {
	const callable = new Set<string>();
	for (const name of deferred) {
		if (reasons.inUse.has(name) || reasons.toldCallable.has(name) || reasons.declaredEager.has(name) || reasons.announcing.has(name)) callable.add(name);
	}
	return callable;
}

/**
 * pi's active set with exactly the `callable` deferred tools active (those
 * pi has registered) and no `withheld` tool; every other tool as it was. The
 * input itself when nothing changes.
 */
export function reconcileActive(
	active: readonly string[],
	deferred: ReadonlySet<string>,
	callable: ReadonlySet<string>,
	withheld: ReadonlySet<string>,
	registered: ReadonlySet<string>,
): readonly string[] {
	const kept = active.filter((name) => !withheld.has(name) && (!deferred.has(name) || callable.has(name)));
	const added = [...callable].filter((name) => registered.has(name) && !withheld.has(name) && !kept.includes(name));
	return kept.length === active.length && added.length === 0 ? active : [...kept, ...added];
}

type WireTool = Record<string, unknown> & { name: string };
type WireBlock = Record<string, unknown> & { type?: unknown };
type WireMessage = { role?: unknown; content?: unknown };

/** A deferred definition in pi's own `convertTools` shape (findings §7). */
function deferredDefinition(tool: DeferrableToolInfo): WireTool {
	return {
		name: tool.name,
		description: tool.description ?? "",
		input_schema: {
			type: "object",
			properties: tool.parameters?.properties ?? {},
			required: tool.parameters?.required ?? [],
		},
		defer_loading: true,
	};
}

/** The list with pi's cache breakpoint on its last item (a no-op without one). */
function withBreakpointOnLast<T extends Record<string, unknown>>(items: T[], cache_control: unknown): T[] {
	if (cache_control === undefined || items.length === 0) return items;
	return [...items.slice(0, -1), { ...items[items.length - 1], cache_control }];
}

/** {@link registryNameOnWire}'s lookup: a wire name's registry name, and whether a name is ambiguous. */
export interface RegistryNameLookup {
	(wireName: string): string | undefined;
	/** The name matches more than one registry tool ignoring case, or its one match is on the wire under its own name too. */
	ambiguous(wireName: string): boolean;
}

/**
 * The registry tool each name on the wire stands for, read from the request:
 * the tool of that exact name, else the one registry tool whose name equals it
 * ignoring case (the names pi sends on the Anthropic login path, findings
 * §87). No match is a guess: a name that two registry tools share ignoring
 * case (`mcp__s__getUser` and `mcp__s__getuser`), or whose one match the wire
 * also carries under its own name, matches nothing and is `ambiguous`.
 */
export function registryNameOnWire(registry: readonly string[], wireNames: ReadonlySet<string>): RegistryNameLookup {
	const exact = new Set(registry);
	const byFolded = new Map<string, string[]>();
	for (const name of exact) byFolded.set(name.toLowerCase(), [...(byFolded.get(name.toLowerCase()) ?? []), name]);
	const candidates = (wireName: string) => byFolded.get(wireName.toLowerCase()) ?? [];
	const ambiguous = (wireName: string) => {
		if (exact.has(wireName)) return false;
		const matches = candidates(wireName);
		return matches.length > 1 || (matches.length === 1 && wireNames.has(matches[0]));
	};
	const lookup = (wireName: string) => {
		if (exact.has(wireName)) return wireName;
		const matches = candidates(wireName);
		return matches.length === 1 && !wireNames.has(matches[0]) ? matches[0] : undefined;
	};
	return Object.assign(lookup, { ambiguous });
}

/**
 * An Anthropic request whose `tools` array is byte-identical to request 1's,
 * whatever `tool_search` has loaded since — the client side of Anthropic's
 * deferred-tool contract, which pi 0.86 no longer supplies for One Code
 * (rationale and measurements: working-docs/decisions/caching.md "Loaded deferred
 * tools stay deferred on the wire", findings §7).
 *
 * - Every registry tool `isDeferred` that is not eager on the wire is appended
 *   as a `defer_loading: true` definition, sorted by name; pi's own rendering
 *   of a later-deferred registry tool is replaced by ours.
 * - A loaded tool pi promoted to eager is demoted back to deferred, the tools
 *   cache breakpoint moves to the last remaining eager tool, and the
 *   `tool_search` result that loaded it (`loads`) is rewritten to
 *   `tool_reference` blocks, its own content moving to trailing sibling blocks
 *   that take the result's breakpoint (Anthropic rejects references mixed with
 *   ordinary result content). Demotion happens only when that result is on the
 *   wire and precedes every `tool_use` of the tool; otherwise the tool stays
 *   eager (one accepted cache miss, never a request Anthropic rejects).
 * - A tool the request adds mid-session by `tool_addition` (`additions`,
 *   request/tool-search/tool-additions.ts) is demoted the same way: its addition block
 *   references it, so it needs no `tool_search` result.
 * - pi's own deferred entries that are not registry tools (its
 *   `__pi_deferred_placeholder__`) stay in place.
 * - The names pi sends on the Anthropic login path differ from the registry's
 *   in case only (`Read` for `read`). Each wire name is matched to its registry
 *   tool by {@link registryNameOnWire}, read from the request alone, and every
 *   tool the request carries keeps the name it carries.
 *
 * Returns undefined (leave the payload alone) when the request carries no
 * tools, a wire name matches no registry tool or more than one, or a renamed
 * tool is deferred (pi renders it eager under a name the deferred tail would
 * not carry, so a demotion would declare it twice). Never mutates its input.
 */
export function stabilizeDeferredTools(
	payload: Record<string, unknown>,
	tools: readonly DeferrableToolInfo[],
	isDeferred: (name: string) => boolean,
	loads: ToolSearchLoads = new Map(),
	additions: ReadonlySet<string> = new Set(),
): Record<string, unknown> | undefined {
	const existing = payload.tools;
	if (!Array.isArray(existing) || existing.length === 0) return undefined;
	if (existing.some((raw) => typeof (raw as WireTool | null)?.name !== "string")) return undefined;
	const wireNames = new Set((existing as WireTool[]).map((tool) => tool.name));
	const registryNameOf = registryNameOnWire(tools.map((t) => t.name), wireNames);

	const eager: WireTool[] = [];
	const anchors: WireTool[] = [];
	// The registry names of the eager tools, whatever spelling the wire uses.
	const eagerNames = new Set<string>();
	for (const raw of existing) {
		const tool = raw as WireTool;
		const own = registryNameOf(tool.name);
		if (own === undefined) {
			// pi's own deferred entries (its placeholder) stay in place.
			if (tool.defer_loading === true && !registryNameOf.ambiguous(tool.name)) anchors.push(tool);
			else return undefined;
			continue;
		}
		// A renamed tool is only ever eager here, so the demotion below never
		// touches one. The demotion matches tool calls and loads by wire name and
		// asks `isDeferred` and `eagerNames` by registry name (`registryName`).
		if (own !== tool.name && (tool.defer_loading === true || isDeferred(own))) return undefined;
		if (tool.defer_loading !== true) {
			eager.push(tool);
			eagerNames.add(own);
		}
	}

	/** The registry name of an eager tool's wire name. */
	const registryName = (wire: string) => registryNameOf(wire) ?? wire;
	const messages: WireMessage[] = Array.isArray(payload.messages) ? (payload.messages as WireMessage[]) : [];
	const referencesAt = new Map<string, string[]>();
	const demoted = new Set<string>();
	if (loads.size > 0 && eager.some((tool) => isDeferred(registryName(tool.name)))) {
		// Message index of each tool's first use and of each tool result: a
		// reference is valid only ahead of every use of the tool.
		const firstUse = new Map<string, number>();
		const resultAt = new Map<string, number>();
		const duplicateResults = new Set<string>();
		const searchCalls = new Set<string>();
		messages.forEach((message, index) => {
			if (!Array.isArray(message?.content)) return;
			for (const block of message.content as WireBlock[]) {
				if (block?.type === "tool_use" && typeof block.name === "string") {
					if (!firstUse.has(block.name)) firstUse.set(block.name, index);
					if (block.name === TOOL_SEARCH && typeof block.id === "string") searchCalls.add(block.id);
				} else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
					if (resultAt.has(block.tool_use_id)) duplicateResults.add(block.tool_use_id);
					resultAt.set(block.tool_use_id, index);
				}
			}
		});
		// A model switch can rewrite a stored load's id. Use its on-wire
		// tool_search call only when the id identifies one load and one result.
		const wireLoads = new Map(loads);
		for (const [id, names] of loads) {
			if (resultAt.has(id)) continue;
			const wireId = anthropicWireCallId(id);
			if (!searchCalls.has(wireId) || duplicateResults.has(wireId) || loads.has(wireId)) continue;
			wireLoads.set(wireId, wireLoads.has(wireId) ? [] : names);
		}
		const loaderOf = earliestLoads(wireLoads, (callId) => resultAt.get(callId));
		for (const tool of eager) {
			if (!isDeferred(registryName(tool.name))) continue;
			const loader = loaderOf.get(tool.name);
			if (loader === undefined) continue;
			const use = firstUse.get(tool.name);
			if (use !== undefined && use < loader.at) continue;
			demoted.add(tool.name);
			referencesAt.set(loader.callId, [...(referencesAt.get(loader.callId) ?? []), tool.name]);
		}
		// References in the order the query named them, as Claude Code lists them.
		for (const [callId, names] of referencesAt) {
			const order = wireLoads.get(callId) ?? [];
			referencesAt.set(callId, [...names].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
		}
	}

	for (const tool of eager) if (additions.has(tool.name) && isDeferred(registryName(tool.name))) demoted.add(tool.name);

	// pi puts the tools breakpoint on the last eager tool; if that one is demoted
	// the breakpoint moves to the new last one, otherwise nothing moves.
	const last = eager.at(-1);
	const keptEager = withBreakpointOnLast(
		eager.filter((tool) => !demoted.has(tool.name)),
		last !== undefined && demoted.has(last.name) ? last.cache_control : undefined,
	);
	if (keptEager.length === 0) return undefined;
	for (const name of demoted) eagerNames.delete(registryName(name));
	const deferred = tools
		.filter((t) => isDeferred(t.name) && !eagerNames.has(t.name))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map(deferredDefinition);
	return {
		...payload,
		tools: [...keptEager, ...anchors, ...deferred],
		messages: referencesAt.size === 0 ? payload.messages : messages.map((m) => withToolReferences(m, referencesAt)),
	};
}

/**
 * The user message with each loading `tool_result` rewritten to carry its
 * `tool_reference` blocks and its original content moved to trailing sibling
 * blocks; a breakpoint on the rewritten result moves to the new last block so
 * the whole message stays inside the cached prefix.
 */
function withToolReferences(message: WireMessage, referencesAt: ReadonlyMap<string, readonly string[]>): WireMessage {
	if (message?.role !== "user" || !Array.isArray(message.content)) return message;
	const content = message.content as WireBlock[];
	if (!content.some((block) => block?.type === "tool_result" && referencesAt.has(block.tool_use_id as string))) return message;

	const blocks: WireBlock[] = [];
	const siblings: WireBlock[] = [];
	let movedBreakpoint: unknown;
	for (const block of content) {
		const names = block?.type === "tool_result" ? referencesAt.get(block.tool_use_id as string) : undefined;
		if (!names) {
			blocks.push(block);
			continue;
		}
		const { content: original, cache_control, ...rest } = block;
		if (cache_control !== undefined) movedBreakpoint = cache_control;
		blocks.push({ ...rest, content: names.map((name) => ({ type: "tool_reference", tool_name: name })) });
		if (typeof original === "string") {
			if (original.trim().length > 0) siblings.push({ type: "text", text: withClaudeCodeLoadText(original) });
		} else if (Array.isArray(original)) {
			siblings.push(...(original as WireBlock[]));
		}
	}
	return { ...message, content: withBreakpointOnLast([...blocks, ...siblings], movedBreakpoint) };
}

/**
 * The text beside the references: Claude Code's "Tool loaded." in place of the
 * plain success sentence, which names what the references already carry. A
 * sentence with a not-found note, and anything after it, stays as it was.
 */
function withClaudeCodeLoadText(text: string): string {
	return text.replace(LOADED_SENTENCE, toolSearchResultText.toolLoaded);
}

/**
 * The earliest on-wire load of each tool: the `tool_search` call whose result
 * sits first in the conversation (`resultAt` is its index, undefined when it is
 * not on the wire).
 */
function earliestLoads(loads: ToolSearchLoads, resultAt: (callId: string) => number | undefined): Map<string, { callId: string; at: number }> {
	const loaderOf = new Map<string, { callId: string; at: number }>();
	for (const [callId, names] of loads) {
		const at = resultAt(callId);
		if (at === undefined) continue;
		for (const name of names) {
			const current = loaderOf.get(name);
			if (current === undefined || at < current.at) loaderOf.set(name, { callId, at });
		}
	}
	return loaderOf;
}


/** How a Responses model takes a mid-conversation tool load (pi-ai's model `compat` fields). */
export interface ToolLoadCompat {
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}

/** The model fields that say whether, and how, a Responses request can add a tool mid-conversation. */
export interface ResponsesToolLoadModel {
	api?: string;
	compat?: ToolLoadCompat;
}

/**
 * The model's tool-load compat when it takes a mid-conversation tool load in
 * pi-ai's native Responses shape, else undefined.
 */
export function responsesToolLoadCompat(model: ResponsesToolLoadModel | undefined): ToolLoadCompat | undefined {
	if (!model?.api || !RESPONSES_APIS.has(model.api)) return undefined;
	const compat = model.compat;
	return compat?.supportsAdditionalTools === true || compat?.supportsToolSearch === true ? compat : undefined;
}

type WireItem = Record<string, unknown>;

/**
 * A Responses request whose starting tools stay request 1's whatever
 * `tool_search` has loaded since: the OpenAI side of
 * {@link stabilizeDeferredTools}. pi 0.86 and later put a loaded tool into
 * `tools` for One Code (its forced system prompt collapses tool changes into
 * the head, findings §7), so every load re-cached the whole conversation (0
 * cached tokens on the request after a load on `openai-codex`, findings §45).
 *
 * The starting tools are a top-level `tools` array (pi 1.0 to 1.3, and
 * models pi does not flag) or, from pi 1.4.0, an `additional_tools` item at
 * the head of the input (findings §78); this reads which from the payload.
 * A loaded registry tool leaves that list and enters the input right before the
 * `function_call_output` of the `tool_search` call that loaded it, in pi-ai's
 * own native shape (`convertResponsesMessages` `appendSystemToolAdditions`):
 * an `additional_tools` developer item when the request already declares in
 * items or the model supports one, else a `tool_search_call` +
 * `tool_search_output` pair whose tools carry `defer_loading: true`. A tool
 * the model called before that output, or whose loading output is not on the
 * wire, stays where pi declared it.
 *
 * Returns undefined (leave the payload alone) when nothing moves. Never
 * mutates its input.
 */
export function stabilizeResponsesToolLoads(
	payload: Record<string, unknown>,
	isDeferred: (name: string) => boolean,
	loads: ToolSearchLoads,
	compat: ToolLoadCompat,
): Record<string, unknown> | undefined {
	const input = payload.input;
	if (!Array.isArray(input) || loads.size === 0) return undefined;
	// Where the request declares its starting tools: a top-level array (pi 1.0
	// to 1.3, and models pi does not flag), or an `additional_tools` item at the
	// head of the input (pi 1.4.0 and later, findings §78). Read from the bytes.
	const headItem = leadingToolsItem(payload.tools, input);
	const tools = headItem ? headItem.tools : payload.tools;
	if (!Array.isArray(tools)) return undefined;

	// Input index of each tool output and of each tool's first call. pi sends a
	// call id as `<call_id>|<item_id>`; the wire's `call_id` is the first part.
	const outputAt = new Map<string, number>();
	const firstUse = new Map<string, number>();
	(input as WireItem[]).forEach((item, index) => {
		if (item?.type === "function_call_output" && typeof item.call_id === "string") outputAt.set(item.call_id, index);
		else if ((item?.type === "function_call" || item?.type === "custom_tool_call") && typeof item.name === "string" && !firstUse.has(item.name)) {
			firstUse.set(item.name, index);
		}
	});
	const loaderOf = earliestLoads(loads, (callId) => outputAt.get(callId.split("|")[0]));

	const movedAt = new Map<number, WireItem[]>();
	const kept: unknown[] = [];
	for (const raw of tools) {
		const tool = raw as WireItem | null;
		const name = typeof tool?.name === "string" ? tool.name : undefined;
		const at = name !== undefined && isDeferred(name) ? loaderOf.get(name)?.at : undefined;
		const use = name !== undefined ? firstUse.get(name) : undefined;
		if (at === undefined || (use !== undefined && use < at)) {
			kept.push(raw);
			continue;
		}
		movedAt.set(at, [...(movedAt.get(at) ?? []), tool as WireItem]);
	}
	if (movedAt.size === 0) return undefined;

	// A request that declares in items takes another item, shaped like its
	// head; the top-level shape takes what the model's compat supports.
	const nextInput: unknown[] = [];
	(input as WireItem[]).forEach((item, index) => {
		const moved = movedAt.get(index);
		if (moved) nextInput.push(...(headItem ? [toolsItemFor(moved, headItem)] : toolLoadItems(moved, String(item.call_id), compat)));
		nextInput.push(headItem && index === 0 ? { ...headItem, tools: kept } : item);
	});
	return headItem ? { ...payload, input: nextInput } : { ...payload, tools: kept, input: nextInput };
}

/** pi-ai's native items for tools added at one point of a Responses conversation. */
function toolLoadItems(tools: WireItem[], loaderCallId: string, compat: ToolLoadCompat): WireItem[] {
	if (compat.supportsAdditionalTools) return [toolsItemFor(tools)];
	const names = tools.map((tool) => String(tool.name));
	const callId = `pi_tool_load_${createHash("sha256").update(`${loaderCallId}:${names.join(",")}`).digest("hex").slice(0, 16)}`;
	return [
		{ type: "tool_search_call", call_id: callId, execution: "client", status: "completed", arguments: { query: names.join(" "), limit: names.length } },
		{ type: "tool_search_output", call_id: callId, execution: "client", status: "completed", tools: tools.map((tool) => ({ ...tool, defer_loading: true })) },
	];
}

/**
 * The bare error pi's core dispatcher returns when the model calls a tool whose
 * schema isn't in the active set — including every deferred tool before
 * `tool_search` loads it (pi-agent-core `prepareToolCall`). The message is
 * `Tool <name> not found`; this recovers `<name>` so a deferred miss can be
 * steered back to `tool_search`. Returns undefined for any other error text.
 */
export function toolNotFoundName(text: string): string | undefined {
	return /^Tool (\S+) not found$/.exec(text.trim())?.[1];
}

/** Flatten a tool result's content blocks to plain text (results are untyped over the bus). */
export function resultText(result: unknown): string {
	const content = (result as { content?: unknown })?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : ""))
		.join("");
}

/**
 * The one-shot correction that rides in right after a deferred tool's
 * "not found" failure, pointing the model at `tool_search` instead of leaving it
 * to recover from the bare error on its own.
 */
export function deferredMissReminderText(name: string): string {
	return toolSearchResultText.missReminder({ name });
}

/**
 * The notice for a resumed session whose first message still lists deferred
 * tools (that message keeps its bytes) while this run's tool list leaves
 * tool_search out (`deferralEnabled`): nothing can load them now.
 */
export function loaderUnavailableReminderText(): string {
	return toolSearchResultText.loaderUnavailable;
}

/**
 * The correction for a tool WITHHOLD_CHANNEL took away (the task tools while
 * the ENABLE_TODO_TOOLS knob is off): unlike an ordinary deferred miss, `tool_search`
 * cannot load it — the name is gone from the registry, not merely inactive —
 * so the steer must NOT repeat `deferredMissReminderText`'s "load it with
 * tool_search" advice, which would just fail again.
 */
export function withheldMissReminderText(name: string): string {
	return toolSearchResultText.withheldMiss({ name });
}

/**
 * A call to a tool the conversation still declares (the epoch's recorded
 * tools stay declared, decisions/caching.md "record once") that this session
 * no longer runs: a setting turned it off, or an extension stopped offering it.
 */
export function unavailableToolReminderText(name: string): string {
	return toolSearchResultText.unavailable({ name });
}

export interface SearchMatch {
	name: string;
	score: number;
}

/**
 * The exact names a `select:` query asks for (lowercased and mapped through the
 * Claude Code alias table), or undefined when the query is not a select: query.
 * A CC-trained model writes `select:WebFetch,NotebookEdit`; without the alias
 * pass those are "not found — check spelling" even though the tools exist under
 * our names (TOOL-FIDELITY-REVIEW-2026-09-07 M1). Lets tool_search report which
 * requested names matched nothing instead of silently dropping them.
 */
export function selectedNames(query: string): string[] | undefined {
	return selectedRequests(query)?.map((request) => request.name);
}

/**
 * {@link selectedNames} with each name as the model wrote it, so a "not found"
 * note quotes the model's spelling: `select:find,grep,glob` maps `glob` to
 * `find`, and quoting the mapped names read "find, grep, find".
 */
export function selectedRequests(query: string): { name: string; asWritten: string }[] | undefined {
	const trimmed = query.trim();
	if (!trimmed.toLowerCase().startsWith("select:")) return undefined;
	return trimmed
		.slice("select:".length)
		.split(",")
		.map((n) => n.trim())
		.filter(Boolean)
		// normalizeToolName lowercases ordinary names but PRESERVES case for
		// `mcp__…` names; the trailing toLowerCase keeps select: case-insensitive
		// for those too. Don't drop it as "redundant".
		.map((asWritten) => ({ name: normalizeToolName(asWritten).toLowerCase(), asWritten }));
}

/**
 * Claude Code's ToolSearch query syntax:
 *   "select:Read,Edit"  — exact names, no scoring
 *   "+slack send"       — require "slack" in the tool name, rank by the rest
 *   "notebook jupyter"  — keyword search over name, description, keywords
 */
export function searchTools(query: string, tools: SearchableTool[], maxResults = 5): SearchMatch[] {
	const trimmed = query.trim();

	const selected = selectedNames(query);
	if (selected) {
		return tools
			.filter((t) => selected.includes(t.name.toLowerCase()))
			.map((t) => ({ name: t.name, score: Number.POSITIVE_INFINITY }));
	}

	const rawTerms = trimmed.toLowerCase().split(/[^a-z0-9_+]+/).filter(Boolean);
	const required = rawTerms.filter((t) => t.startsWith("+")).map((t) => t.slice(1)).filter(Boolean);
	const terms = rawTerms.filter((t) => !t.startsWith("+"));

	const scored = tools
		.filter((t) => required.every((r) => t.name.toLowerCase().includes(r)))
		.map((t) => {
			const haystack = `${t.name} ${t.description} ${t.keywords.join(" ")}`.toLowerCase();
			let score = required.length * 2;
			for (const term of terms) {
				if (t.name.toLowerCase().includes(term)) score += 2;
				else if (haystack.includes(term)) score += 1;
			}
			return { name: t.name, score };
		})
		.filter((m) => m.score > 0);

	return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, maxResults);
}
