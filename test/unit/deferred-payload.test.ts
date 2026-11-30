import { describe, expect, it } from "vitest";
import {
	registryNameOnWire,
	stabilizeDeferredTools,
	stabilizeResponsesToolLoads,
	responsesToolLoadCompat,
	supportsToolReferences,
	toolSearchLoads,
} from "../../extensions/lib/request/deferred.ts";
import { type Item, real, toolsItem as headWith } from "./helpers/responses-fixture.ts";
import { totalTokensBlock } from "../../extensions/lib/context/budget.ts";
import { toolSearchResultText } from "../../extensions/lib/request/tool-search-text.ts";

/** tool_search's result for a load, in the profile's words. */
const loadedResult = (added: string[], missing: string[] = []) => toolSearchResultText.result({ added, already: [], refused: [], missing, withdrawn: [] });
const budgetLine = totalTokensBlock(9);

describe("supportsToolReferences", () => {
	it("is first-party Claude 4.5+ and Haiku 4.5 or later, not older Haikus or gateways", () => {
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-sonnet-5" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-opus-4-5-20251101" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-fable-5-1" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-opus-4-1" })).toBe(false);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-4-5" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-4-5-20251001" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-5-5" })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-4" })).toBe(false);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-4-20250101" })).toBe(false);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-3-5-haiku" })).toBe(false);
		expect(supportsToolReferences({ provider: "openrouter", id: "anthropic/claude-haiku-4.5" })).toBe(false);
		expect(supportsToolReferences({ provider: "openrouter", id: "anthropic/claude-sonnet-5" })).toBe(false);
		expect(supportsToolReferences(undefined)).toBe(false);
	});

	it("lets the model's compat flag override the rule either way", () => {
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-haiku-4-5", compat: { supportsToolReferences: true } })).toBe(true);
		expect(supportsToolReferences({ provider: "anthropic", id: "claude-sonnet-5", compat: { supportsToolReferences: false } })).toBe(false);
	});
});

const registry = [
	{ name: "read", description: "Read a file", parameters: { properties: { path: { type: "string" } }, required: ["path"] } },
	{ name: "tool_search", description: "Search", parameters: { properties: { query: { type: "string" } }, required: ["query"] } },
	{ name: "web_fetch", description: "Fetch", parameters: { properties: { url: { type: "string" } }, required: ["url"] } },
	{ name: "lsp_diagnostics", description: "Diagnostics", parameters: { properties: { path: { type: "string" } } } },
	{ name: "mcp__s__t", description: undefined, parameters: undefined },
];
const deferredNames = new Set(["web_fetch", "lsp_diagnostics", "mcp__s__t"]);
const deferred = (name: string) => deferredNames.has(name);

const deferredDef = (name: string) => {
	const tool = registry.find((t) => t.name === name)!;
	return {
		name,
		description: tool.description ?? "",
		input_schema: { type: "object", properties: tool.parameters?.properties ?? {}, required: tool.parameters?.required ?? [] },
		defer_loading: true,
	};
};
/** Request 1's tools on the wire after the hook: pi's eager entries, then every deferred tool sorted. */
const request1Tools = [
	{ name: "read", input_schema: {} },
	{ name: "tool_search", input_schema: {}, cache_control: { type: "ephemeral" } },
	deferredDef("lsp_diagnostics"),
	deferredDef("mcp__s__t"),
	deferredDef("web_fetch"),
];

const breakpoint = { type: "ephemeral" };
const loadMessages = (extra: unknown[] = [], callId = "toolu_1") => [
	{ role: "user", content: [{ type: "text", text: "hi" }] },
	{ role: "assistant", content: [{ type: "tool_use", id: callId, name: "tool_search", input: { query: "select:web_fetch" } }] },
	{
		role: "user",
		content: [{ type: "tool_result", tool_use_id: callId, content: loadedResult(["web_fetch"]), is_error: false, cache_control: breakpoint }],
	},
	...extra,
];

describe("stabilizeDeferredTools", () => {
	it("appends every missing deferred tool as defer_loading, sorted by name, in pi's schema shape", () => {
		const payload = { model: "claude-sonnet-5", tools: request1Tools.slice(0, 2), messages: [] };
		const out = stabilizeDeferredTools(payload, registry, deferred)!;
		expect(out).toBeDefined();
		expect(out.tools).toEqual(request1Tools);
		expect(out.messages).toBe(payload.messages);
		// Never mutates the input.
		expect(payload.tools).toHaveLength(2);
	});

	it("returns undefined without throwing when no eager registry tool remains on the wire", () => {
		// Every registry tool already carries defer_loading, and the rest are pi
		// anchors, so `eager` is empty — the final-eager-tool lookup must not deref
		// an undefined entry inside the before_provider_request hook.
		const anchor = { name: "__pi_deferred_placeholder__", input_schema: {}, defer_loading: true };
		const payload = { tools: [deferredDef("web_fetch"), deferredDef("lsp_diagnostics"), anchor], messages: [] };
		expect(() => stabilizeDeferredTools(payload, registry, deferred)).not.toThrow();
		expect(stabilizeDeferredTools(payload, registry, deferred)).toBeUndefined();
	});

	it("is idempotent: a payload already in request 1's shape comes back equal", () => {
		const payload = { tools: request1Tools, messages: [] };
		expect(stabilizeDeferredTools(payload, registry, deferred)).toEqual(payload);
	});

	it("demotes a loaded tool pi promoted to eager and references it from the tool_search result that loaded it", () => {
		// pi 0.86 (forced system prompt): the loaded tool is the last eager entry and carries the tools breakpoint.
		const payload = {
			tools: [
				{ name: "read", input_schema: {} },
				{ name: "tool_search", input_schema: {} },
				{ name: "web_fetch", input_schema: { type: "object", properties: {} }, eager_input_streaming: true, cache_control: breakpoint },
			],
			messages: loadMessages(),
		};
		const loads = new Map([["toolu_1", ["web_fetch"]]]);
		const out = stabilizeDeferredTools(payload, registry, deferred, loads)!;
		// Byte-identical to request 1: eager block, breakpoint back on the last eager tool, full deferred tail.
		expect(out.tools).toEqual(request1Tools);
		const messages = out.messages as Array<{ role: string; content: unknown[] }>;
		expect(messages.slice(0, 2)).toEqual(payload.messages.slice(0, 2));
		// The result carries only the reference; its text follows as a sibling block holding the breakpoint.
		expect(messages[2]).toEqual({
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: [{ type: "tool_reference", tool_name: "web_fetch" }] },
				{ type: "text", text: toolSearchResultText.toolLoaded, cache_control: breakpoint },
			],
		});
		// Never mutates the input.
		expect(payload.tools[2]).toHaveProperty("cache_control");
		expect((payload.messages[2] as { content: unknown[] }).content).toHaveLength(1);
	});

	it("references the tools in the query's order and keeps a not-found note and later blocks beside them", () => {
		const payload = {
			tools: [
				{ name: "read", input_schema: {} },
				{ name: "tool_search", input_schema: {} },
				{ name: "lsp_diagnostics", input_schema: {} },
				{ name: "web_fetch", input_schema: {} },
			],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "tool_search", input: {} }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: `${loadedResult(["web_fetch", "lsp_diagnostics"])}\n${budgetLine}` }] },
			],
		};
		const out = stabilizeDeferredTools(payload, registry, deferred, new Map([["toolu_1", ["web_fetch", "lsp_diagnostics"]]]))!;
		const message = (out.messages as Array<{ content: Array<Record<string, unknown>> }>)[2];
		expect(message.content[0].content).toEqual([
			{ type: "tool_reference", tool_name: "web_fetch" },
			{ type: "tool_reference", tool_name: "lsp_diagnostics" },
		]);
		expect(message.content[1]).toEqual({ type: "text", text: `${toolSearchResultText.toolLoaded}\n${budgetLine}` });
		const noted = { ...payload, messages: payload.messages.map((m, i) => (i === 2 ? { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: loadedResult(["web_fetch"], ["x"]) }] } : m)) };
		const kept = stabilizeDeferredTools(noted, registry, deferred, new Map([["toolu_1", ["web_fetch"]]]))!;
		expect((kept.messages as Array<{ content: Array<{ text?: string }> }>)[2].content[1].text).toBe(loadedResult(["web_fetch"], ["x"]));
	});

	it("references a tool loaded on Responses when Anthropic rewrites and shortens the call id", () => {
		const storedId = "call_1|fc_" + "a".repeat(64);
		const wireId = "call_1_fc_" + "a".repeat(54);
		const payload = {
			tools: [{ name: "read", input_schema: {} }, { name: "tool_search", input_schema: {} }, { name: "web_fetch", input_schema: {}, cache_control: breakpoint }],
			messages: loadMessages([], wireId),
		};
		const out = stabilizeDeferredTools(payload, registry, deferred, new Map([[storedId, ["web_fetch"]]]))!;
		expect(out.tools).toEqual(request1Tools);
		const native = stabilizeDeferredTools(payload, registry, deferred, new Map([[wireId, ["web_fetch"]]]))!;
		expect(out.messages).toEqual(native.messages);
	});

	it("leaves ambiguous rewritten loads eager and prefers an exact call id", () => {
		const wireId = "call_1_fc_1";
		const payload = { tools: [{ name: "tool_search" }, { name: "web_fetch" }, { name: "lsp_diagnostics" }], messages: loadMessages([], wireId) };
		const loads = new Map([["call_1|fc_1", ["web_fetch"]], ["call_1/fc_1", ["lsp_diagnostics"]]]);
		const ambiguous = stabilizeDeferredTools(payload, registry, deferred, loads)!;
		expect(ambiguous.messages).toBe(payload.messages);
		expect(ambiguous.tools).toEqual([...payload.tools, deferredDef("mcp__s__t")]);
		loads.set(wireId, ["web_fetch"]);
		const exact = stabilizeDeferredTools(payload, registry, deferred, loads)!;
		expect(exact.messages).toMatchObject([{}, {}, { content: [{ content: [{ type: "tool_reference", tool_name: "web_fetch" }] }, { type: "text" }] }]);
	});

	it("never attaches a rewritten load to an unrelated tool or duplicate results", () => {
		const wireId = "call_1_fc_1";
		const result = { role: "user", content: [{ type: "tool_result", tool_use_id: wireId, content: "text" }] };
		const call = (name: string) => ({ role: "assistant", content: [{ type: "tool_use", id: wireId, name, input: {} }] });
		const loads = new Map([["call_1|fc_1", ["web_fetch"]]]);
		for (const messages of [[call("read"), result], [call("tool_search"), result, call("read"), result]]) {
			const payload = { tools: [{ name: "tool_search" }, { name: "web_fetch" }], messages };
			expect(stabilizeDeferredTools(payload, registry, deferred, loads)?.messages).toBe(messages);
		}
	});

	it("keeps the rewritten result stable on later requests, where the breakpoint has moved on", () => {
		const later = loadMessages([
			{ role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "web_fetch", input: { url: "https://x" } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "page", cache_control: breakpoint }] },
		]);
		delete (later[2] as { content: Array<Record<string, unknown>> }).content[0].cache_control;
		const payload = {
			tools: [{ name: "read", input_schema: {} }, { name: "tool_search", input_schema: {} }, { name: "web_fetch", input_schema: {}, cache_control: breakpoint }],
			messages: later,
		};
		const out = stabilizeDeferredTools(payload, registry, deferred, new Map([["toolu_1", ["web_fetch"]]]))!;
		expect(out.tools).toEqual(request1Tools);
		const messages = out.messages as Array<{ content: Array<Record<string, unknown>> }>;
		expect(messages[2].content).toEqual([
			{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: [{ type: "tool_reference", tool_name: "web_fetch" }] },
			{ type: "text", text: toolSearchResultText.toolLoaded },
		]);
		// The use after the load is untouched, and so is its breakpoint.
		expect(messages[4].content[0]).toHaveProperty("cache_control");
	});

	it("groups several tools loaded by one call into one result, and array result content into sibling blocks", () => {
		const payload = {
			tools: [
				{ name: "tool_search", input_schema: {} },
				{ name: "web_fetch", input_schema: {} },
				{ name: "lsp_diagnostics", input_schema: {} },
			],
			messages: [
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "tool_search", input: {} }] },
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "Loaded both." }, { type: "text", text: "<system-reminder>x</system-reminder>" }] },
					],
				},
			],
		};
		const out = stabilizeDeferredTools(payload, registry, deferred, new Map([["toolu_1", ["web_fetch", "lsp_diagnostics"]]]))!;
		expect((out.tools as Array<{ name: string; defer_loading?: boolean }>).map((t) => `${t.name}${t.defer_loading ? "(D)" : ""}`)).toEqual([
			"tool_search",
			"lsp_diagnostics(D)",
			"mcp__s__t(D)",
			"web_fetch(D)",
		]);
		expect((out.messages as Array<{ content: unknown[] }>)[1].content).toEqual([
			{
				type: "tool_result",
				tool_use_id: "toolu_1",
				content: [
					{ type: "tool_reference", tool_name: "web_fetch" },
					{ type: "tool_reference", tool_name: "lsp_diagnostics" },
				],
			},
			{ type: "text", text: "Loaded both." },
			{ type: "text", text: "<system-reminder>x</system-reminder>" },
		]);
	});

	it("keeps a loaded tool eager when its load is not on the wire or a use precedes it (the miss is accepted, never an invalid request)", () => {
		const eagerLoaded = [{ name: "tool_search", input_schema: {} }, { name: "web_fetch", input_schema: {} }];
		// Activated some other way (no tool_search load recorded): messages pass through untouched.
		const messages = loadMessages();
		const noLoad = stabilizeDeferredTools({ tools: eagerLoaded, messages }, registry, deferred)!;
		expect((noLoad.tools as Array<{ name: string; defer_loading?: boolean }>).filter((t) => !t.defer_loading).map((t) => t.name)).toEqual([
			"tool_search",
			"web_fetch",
		]);
		expect(noLoad.messages).toBe(messages);
		// The load result was compacted away: the id is known but no tool_result carries it.
		const compacted = stabilizeDeferredTools(
			{ tools: eagerLoaded, messages: [{ role: "user", content: [{ type: "text", text: "summary" }] }] },
			registry,
			deferred,
			new Map([["toolu_1", ["web_fetch"]]]),
		)!;
		expect((compacted.tools as Array<{ name: string }>)[1].name).toBe("web_fetch");
		// Used before the load (an older session shape): a reference after the use would be rejected.
		const usedFirst = stabilizeDeferredTools(
			{
				tools: eagerLoaded,
				messages: [
					{ role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "web_fetch", input: {} }] },
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "page" }] },
					...loadMessages(),
				],
			},
			registry,
			deferred,
			new Map([["toolu_1", ["web_fetch"]]]),
		)!;
		expect((usedFirst.tools as Array<{ name: string; defer_loading?: boolean }>)[1]).toMatchObject({ name: "web_fetch" });
		expect((usedFirst.tools as Array<{ defer_loading?: boolean }>)[1].defer_loading).toBeUndefined();
	});

	it("keeps pi's own deferred anchor in place and replaces pi's later-deferred rendering of a registry tool", () => {
		const anchor = { name: "__pi_deferred_placeholder__", description: "Reserved.", input_schema: { type: "object", properties: {}, required: [] }, defer_loading: true };
		const payload = {
			tools: [
				{ name: "read", input_schema: {} },
				{ name: "tool_search", input_schema: {}, cache_control: breakpoint },
				anchor,
				{ name: "web_fetch", input_schema: {}, eager_input_streaming: true, defer_loading: true },
			],
			messages: [],
		};
		const out = stabilizeDeferredTools(payload, registry, deferred)!;
		expect(out.tools).toEqual([request1Tools[0], request1Tools[1], anchor, ...request1Tools.slice(2)]);
		expect(stabilizeDeferredTools(out, registry, deferred)).toEqual(out);
	});

	it("does nothing without a tools array or when a wire name matches no registry tool", () => {
		expect(stabilizeDeferredTools({ messages: [] }, registry, deferred)).toBeUndefined();
		expect(stabilizeDeferredTools({ tools: [], messages: [] }, registry, deferred)).toBeUndefined();
		expect(stabilizeDeferredTools({ tools: [{ name: "Read" }, { name: "ToolSearch" }], messages: [] }, registry, deferred)).toBeUndefined();
		expect(stabilizeDeferredTools({ tools: [{ input_schema: {} }], messages: [] }, registry, deferred)).toBeUndefined();
	});
});

/**
 * The names pi sends on the Anthropic login path: some eager tools go out in
 * another case (`Read` for `read`), every other name as registered. The hook
 * sees them after pi renamed them.
 */
describe("stabilizeDeferredTools on renamed tool names", () => {
	const loginRegistry = [
		{ name: "read", description: "Read a file", parameters: { properties: { path: { type: "string" } }, required: ["path"] } },
		{ name: "bash", description: "Run a command", parameters: { properties: { command: { type: "string" } }, required: ["command"] } },
		{ name: "skill", description: "Run a skill", parameters: { properties: {} } },
		{ name: "tool_search", description: "Search", parameters: { properties: { query: { type: "string" } }, required: ["query"] } },
		{ name: "Agent", description: "Spawn", parameters: { properties: {} } },
		{ name: "cron_list", description: "List jobs", parameters: { properties: {} } },
		{ name: "mcp__s__a", description: "A", parameters: { properties: {} } },
	];
	const loginDeferred = (name: string) => name === "cron_list" || name === "mcp__s__a";
	const def = (name: string) => {
		const tool = loginRegistry.find((t) => t.name === name)!;
		return { name, description: tool.description, input_schema: { type: "object", properties: tool.parameters.properties, required: tool.parameters.required ?? [] }, defer_loading: true };
	};
	const anchor = { name: "__pi_deferred_placeholder__", description: "Reserved.", input_schema: { type: "object", properties: {}, required: [] }, defer_loading: true };
	const renamedEager = [
		{ name: "Read", input_schema: {} },
		{ name: "Bash", input_schema: {} },
		{ name: "tool_search", input_schema: {} },
		{ name: "Skill", input_schema: {} },
		{ name: "Agent", input_schema: {}, cache_control: breakpoint },
	];
	/** Request 1 after the hook: pi's renamed eager entries as carried, its anchor, then the deferred tail. */
	const loginRequest1 = [...renamedEager, anchor, def("cron_list"), def("mcp__s__a")];
	const names = (tools: unknown) => (tools as Array<{ name: string; defer_loading?: boolean }>).map((t) => `${t.name}${t.defer_loading ? "(D)" : ""}`);

	it("defers the registry's deferred tools and keeps every name the request carries", () => {
		const payload = { tools: [...renamedEager, anchor], messages: [] };
		const out = stabilizeDeferredTools(payload, loginRegistry, loginDeferred)!;
		expect(out.tools).toEqual(loginRequest1);
		// No registry spelling of a renamed tool is written back.
		expect(names(out.tools)).not.toContain("read");
		expect(stabilizeDeferredTools(out, loginRegistry, loginDeferred)).toEqual(out);
	});

	it("demotes a tool loaded after the rename and references it under the name its load gave", () => {
		const payload = {
			tools: [...renamedEager.map(({ cache_control: _, ...tool }) => tool), anchor, { name: "cron_list", input_schema: {}, cache_control: breakpoint }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "Bash", input: { command: "ls" } }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "a.txt" }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "tool_search", input: { query: "select:cron_list" } }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: loadedResult(["cron_list"]), cache_control: breakpoint }] },
			],
		};
		const out = stabilizeDeferredTools(payload, loginRegistry, loginDeferred, new Map([["toolu_1", ["cron_list"]]]))!;
		expect(out.tools).toEqual(loginRequest1);
		const messages = out.messages as Array<{ content: Array<Record<string, unknown>> }>;
		// The renamed call is left as pi sent it.
		expect(messages[1]).toBe(payload.messages[1]);
		expect(messages[4].content[0].content).toEqual([{ type: "tool_reference", tool_name: "cron_list" }]);
	});

	it("keeps pi's rendering when a renamed tool is itself deferred", () => {
		const grepRegistry = [...loginRegistry, { name: "grep", description: "Search files", parameters: { properties: {} } }];
		const grepDeferred = (name: string) => loginDeferred(name) || name === "grep";
		// Loaded, so pi rendered it eager under its renamed spelling.
		const loaded = { tools: [...renamedEager, anchor, { name: "Grep", input_schema: {} }], messages: [] };
		expect(stabilizeDeferredTools(loaded, grepRegistry, grepDeferred, new Map([["toolu_1", ["grep"]]]))).toBeUndefined();
		// pi's deferred rendering of it under that spelling would be declared twice beside the tail.
		const deferredRendering = { tools: [...renamedEager, { name: "Grep", input_schema: {}, defer_loading: true }], messages: [] };
		expect(stabilizeDeferredTools(deferredRendering, grepRegistry, grepDeferred)).toBeUndefined();
	});

	it("falls back to pi's rendering when a wire name could stand for two registry tools", () => {
		// Two registered tools that differ only in case: a renamed name cannot tell them apart.
		const twoCases = [...loginRegistry, { name: "mcp__s__getUser", description: "U", parameters: { properties: {} } }, { name: "mcp__s__getuser", description: "u", parameters: { properties: {} } }];
		expect(stabilizeDeferredTools({ tools: [...renamedEager, { name: "MCP__S__GETUSER", input_schema: {} }], messages: [] }, twoCases, loginDeferred)).toBeUndefined();
		// Each one under its own exact name is no guess.
		expect(stabilizeDeferredTools({ tools: [...renamedEager, { name: "mcp__s__getUser", input_schema: {} }], messages: [] }, twoCases, loginDeferred)).toBeDefined();
		// A renamed name whose registry tool the wire also carries under its own name.
		expect(stabilizeDeferredTools({ tools: [...renamedEager, { name: "read", input_schema: {} }], messages: [] }, loginRegistry, loginDeferred)).toBeUndefined();
	});

	it("works on a subagent's request, whose registry and eager set are its own", () => {
		// A child declares fewer tools and defers what its parent injects into it (MCP, SendMessage).
		const childRegistry = [loginRegistry[0], loginRegistry[1], loginRegistry[3], loginRegistry[5], loginRegistry[6], { name: "SendMessage", description: "Message", parameters: { properties: {} } }];
		const childDeferred = (name: string) => loginDeferred(name) || name === "SendMessage";
		const childEager = [{ name: "Read", input_schema: {} }, { name: "Bash", input_schema: {} }, { name: "tool_search", input_schema: {}, cache_control: breakpoint }];
		const first = stabilizeDeferredTools({ tools: [...childEager, anchor], messages: [] }, childRegistry, childDeferred)!;
		expect(names(first.tools)).toEqual(["Read", "Bash", "tool_search", "__pi_deferred_placeholder__(D)", "SendMessage(D)", "cron_list(D)", "mcp__s__a(D)"]);
		const afterLoad = {
			tools: [{ name: "Read", input_schema: {} }, { name: "Bash", input_schema: {} }, { name: "tool_search", input_schema: {} }, anchor, { name: "cron_list", input_schema: {}, cache_control: breakpoint }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "go" }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_c", name: "tool_search", input: {} }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c", content: loadedResult(["cron_list"]) }] },
			],
		};
		expect(stabilizeDeferredTools(afterLoad, childRegistry, childDeferred, new Map([["toolu_c", ["cron_list"]]]))!.tools).toEqual(first.tools);
	});
});

describe("registryNameOnWire", () => {
	it("matches an exact name, else the one registry name equal to it ignoring case", () => {
		const lookup = registryNameOnWire(["read", "tool_search", "Agent"], new Set(["Read", "tool_search", "Agent"]));
		expect(lookup("Read")).toBe("read");
		expect(lookup("tool_search")).toBe("tool_search");
		expect(lookup("Agent")).toBe("Agent");
		expect(lookup("ToolSearch")).toBeUndefined();
		expect(lookup.ambiguous("ToolSearch")).toBe(false);
	});

	it("matches nothing, and says so, when the name could be two tools", () => {
		const lookup = registryNameOnWire(["mcp__s__getUser", "mcp__s__getuser", "read"], new Set(["MCP__S__GETUSER", "Read", "read"]));
		expect(lookup("MCP__S__GETUSER")).toBeUndefined();
		expect(lookup.ambiguous("MCP__S__GETUSER")).toBe(true);
		expect(lookup("mcp__s__getUser")).toBe("mcp__s__getUser");
		// `read` is on the wire under its own name, so `Read` is not it.
		expect(lookup("Read")).toBeUndefined();
		expect(lookup.ambiguous("Read")).toBe(true);
	});
});

describe("responsesToolLoadCompat", () => {
	it("needs a Responses API and pi-ai's tool-load compat flag", () => {
		expect(responsesToolLoadCompat({ api: "openai-responses", compat: { supportsAdditionalTools: true } })).toEqual({ supportsAdditionalTools: true });
		expect(responsesToolLoadCompat({ api: "openai-codex-responses", compat: { supportsToolSearch: true } })).toEqual({ supportsToolSearch: true });
		expect(responsesToolLoadCompat({ api: "openai-responses", compat: {} })).toBeUndefined();
		expect(responsesToolLoadCompat({ api: "openai-completions", compat: { supportsAdditionalTools: true } })).toBeUndefined();
		expect(responsesToolLoadCompat(undefined)).toBeUndefined();
	});
});

describe("stabilizeResponsesToolLoads", () => {
	const fn = (name: string) => ({ type: "function", name, description: `${name} tool`, parameters: { type: "object" }, strict: false });
	const eager = [fn("read"), fn("bash"), fn("tool_search")];
	const deferred = new Set(["cron_list", "web_search"]);
	const isDeferred = (name: string) => deferred.has(name);
	const loadCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "tool_search", arguments: "{}" };
	const loadOutput = { type: "function_call_output", call_id: "call_1", output: "Loaded cron_list." };
	const payload = (input: unknown[]) => ({ model: "gpt-6.1-sol", tools: [...eager, fn("cron_list")], input: [{ role: "user", content: "go" }, ...input] });
	const loads = new Map([["call_1|fc_1", ["cron_list"]]]);

	it("moves a loaded tool from tools into an additional_tools item before the loading output", () => {
		const out = stabilizeResponsesToolLoads(payload([loadCall, loadOutput]), isDeferred, loads, { supportsAdditionalTools: true, supportsToolSearch: true });
		expect(out?.tools).toEqual(eager);
		expect(out?.input).toEqual([
			{ role: "user", content: "go" },
			loadCall,
			{ type: "additional_tools", role: "developer", tools: [fn("cron_list")] },
			loadOutput,
		]);
	});

	it("uses a tool_search_call/output pair with defer_loading when additional_tools is unsupported", () => {
		const out = stabilizeResponsesToolLoads(payload([loadCall, loadOutput]), isDeferred, loads, { supportsToolSearch: true });
		const items = out?.input as Array<Record<string, unknown>>;
		expect(items[2]).toMatchObject({ type: "tool_search_call", execution: "client", status: "completed", arguments: { query: "cron_list", limit: 1 } });
		expect(items[3]).toMatchObject({ type: "tool_search_output", call_id: items[2].call_id, tools: [{ ...fn("cron_list"), defer_loading: true }] });
		expect(items[4]).toEqual(loadOutput);
		// Deterministic, so every later request repeats the same bytes.
		expect(stabilizeResponsesToolLoads(payload([loadCall, loadOutput]), isDeferred, loads, { supportsToolSearch: true })).toEqual(out);
	});

	it("keeps the item in place as the conversation grows, and the tool usable after it", () => {
		const use = { type: "function_call", id: "fc_2", call_id: "call_2", name: "cron_list", arguments: "{}" };
		const out = stabilizeResponsesToolLoads(payload([loadCall, loadOutput, use, { type: "function_call_output", call_id: "call_2", output: "none" }]), isDeferred, loads, { supportsAdditionalTools: true });
		expect(out?.tools).toEqual(eager);
		expect((out?.input as Array<Record<string, unknown>>).map((item) => item.type ?? item.role)).toEqual(["user", "function_call", "additional_tools", "function_call_output", "function_call", "function_call_output"]);
	});

	it("leaves a tool called before its loading output, a load whose output is gone, and non-registry tools alone", () => {
		const early = { type: "function_call", id: "fc_0", call_id: "call_0", name: "cron_list", arguments: "{}" };
		expect(stabilizeResponsesToolLoads(payload([early, loadCall, loadOutput]), isDeferred, loads, { supportsAdditionalTools: true })).toBeUndefined();
		expect(stabilizeResponsesToolLoads(payload([]), isDeferred, loads, { supportsAdditionalTools: true })).toBeUndefined();
		expect(stabilizeResponsesToolLoads(payload([loadCall, loadOutput]), () => false, loads, { supportsAdditionalTools: true })).toBeUndefined();
		expect(stabilizeResponsesToolLoads(payload([loadCall, loadOutput]), isDeferred, new Map(), { supportsAdditionalTools: true })).toBeUndefined();
	});

	it("never mutates its input", () => {
		const body = payload([loadCall, loadOutput]);
		const copy = structuredClone(body);
		stabilizeResponsesToolLoads(body, isDeferred, loads, { supportsAdditionalTools: true });
		expect(body).toEqual(copy);
	});

	describe("on pi 1.4.0's shape, tools in a leading additional_tools item (real elements, fixtures/responses-pi-1.4.0.json)", () => {
		const starting = real.headItem.tools;
		const webFetch = new Map([[`${String(real.loadCall.call_id)}|${String(real.loadCall.id)}`, ["web_fetch"]]]);
		const deferredWeb = (name: string) => name === "web_fetch";
		const body = (input: unknown[]) => ({ ...real.body, input: [headWith([...starting, real.webFetch]), real.prompt, real.userStack, ...input] });

		it("takes the loaded tool out of the head item into an item before its loading output, leaving no top-level tools", () => {
			const out = stabilizeResponsesToolLoads(body([real.loadCall, real.loadOutput]), deferredWeb, webFetch, { supportsAdditionalTools: true, supportsToolSearch: true });
			expect(out?.tools).toBeUndefined();
			expect(out?.input).toEqual([real.headItem, real.prompt, real.userStack, real.loadCall, headWith([real.webFetch]), real.loadOutput]);
		});

		it("uses an additional_tools item whatever the compat says: the request already declares in items", () => {
			const out = stabilizeResponsesToolLoads(body([real.loadCall, real.loadOutput]), deferredWeb, webFetch, { supportsToolSearch: true });
			expect((out?.input as Item[])[4]).toEqual({ type: "additional_tools", role: "developer", tools: [real.webFetch] });
		});

		it("leaves the head alone when the loading output is not in the payload (a later request, its load already recorded)", () => {
			expect(stabilizeResponsesToolLoads(body([]), deferredWeb, webFetch, { supportsAdditionalTools: true })).toBeUndefined();
		});

		it("leaves a payload alone when pi already placed the load itself", () => {
			const native = { ...real.body, input: [real.headItem, real.prompt, real.loadCall, real.loadOutput, headWith([real.webFetch])] };
			expect(stabilizeResponsesToolLoads(native, deferredWeb, webFetch, { supportsAdditionalTools: true })).toBeUndefined();
		});

		it("leaves a payload whose tools it cannot find alone", () => {
			const unknown = { ...real.body, input: [{ type: "tools_update", tools: [...starting, real.webFetch] }, real.loadCall, real.loadOutput] };
			expect(stabilizeResponsesToolLoads(unknown, deferredWeb, webFetch, { supportsAdditionalTools: true })).toBeUndefined();
		});
	});
});

describe("toolSearchLoads", () => {
	it("maps each tool_search result that activated tools to the names it loaded, skipping everything else", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: "hi" } },
			{ type: "message", message: { role: "toolResult", toolName: "tool_search", toolCallId: "toolu_1", details: { added: ["web_fetch"], matches: ["web_fetch"] } } },
			{ type: "message", message: { role: "toolResult", toolName: "tool_search", toolCallId: "toolu_2", details: { added: [], matches: ["web_fetch"] } } },
			{ type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "toolu_3", details: { added: ["x"] } } },
			{ type: "message", message: { role: "toolResult", toolName: "tool_search", toolCallId: "toolu_4", details: { added: ["a", 7, "b"] } } },
			{ type: "compaction", summary: "…" },
		];
		expect([...toolSearchLoads(entries as never)]).toEqual([
			["toolu_1", ["web_fetch"]],
			["toolu_4", ["a", "b"]],
		]);
	});
});
